package orchestrator

// 管道装配：把解析后的用户 / Runner 行展开成按序执行的 Pipeline 与每行的输入文件。
import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

// Pipeline 是组装结果：store.SubmitTask 的直接输入。
type Pipeline struct {
	// Task 已填 ID / Name / Manifest / Resolved / Endpoint / Deploy / Env / SecretEnv。
	Task *store.Task
	// Runners 是含注入行的最终执行序（seq 从 1 连续递增）。
	Runners []*store.RunnerRun
	// Inputs 是输入落盘清单（API 层落库后写 <storage-root>/<task>/input/<runner>/）。
	Inputs []InputFile
	// Endpoint 是外接模式的静态端点（部署模式为 nil，收割后回填）。
	Endpoint *domain.Endpoint
	// DeployDoc 是部署模式提交时冻结的部署描述（外接模式为 nil）。
	DeployDoc *domain.DeployDoc
	// Resolved 是冻结快照（已 marshal 进 Task.Resolved，冗余保留给 dry-run 预览）。
	Resolved ResolvedSnapshot
	// DefaultSecrets 是提交时由平台默认绑定的 secret 环境变量名（升序）：Task 没给、
	// 按同名已登记凭据引用自动绑定。dry-run 与 202 应答据此告诉调用方"不用自己填"。
	DefaultSecrets []string
}

// SecretRefLocation 是已登记凭据引用的物理位置（secret_refs 的一行）。平台只保存位置，
// 不保存、不读取值（C-10）；执行层按它渲染同命名空间的 secretKeyRef。
type SecretRefLocation struct {
	Namespace  string
	SecretName string
	Key        string
}

// SecretSourcePlatform 标记 secret_env 里由平台默认绑定的一项（提交体没给）。
const SecretSourcePlatform = "platform"

// buildPipeline 生成 Task / RunnerRun 行与 resolved 快照（C-5.2 的管道序列）：
//
//	[有 deploy] seq=1 <deploy.runner 解析出的 runner>（input = deploy.input 原文，格式按 runner.yaml）
//	[precheck≠off] seq=+1 <pre_check runner>（name=precheck，input 空、公共参数走 env）
//	seq=+1… 用户 runners[]（仅 test / 显式 pre_check）
//	[deploy runner 声明了 clean_runner] seq=+n <clean runner>（finally，C-5.7）
func (a *Assembler) buildPipeline(ctx context.Context, m *Manifest, users []resolvedUser, precheck precheckDecision,
	deploySpec *domain.RunnerSpec, taskID, actor, actorEmail string, now domain.Clock,
	defaultSecrets map[string]string) (*Pipeline, error) {

	// Task 名（D-78）：缺省用 Task ID 兜底；tasks.manifest 保持提交原文，不回填派生名。
	taskName := strings.TrimSpace(m.Task.Name)
	if taskName == "" {
		taskName = taskID
	}
	t := &store.Task{
		ID:          taskID,
		Name:        taskName,
		SubmittedBy: actor,
		// SubmittedEmail 是提交者邮箱快照（issue #334：命名 slug 的来源，提交时冻结——
		// 已提交任务的名字片段不随邮箱/改名漂移；空=服务账号/Agent/历史）。
		SubmittedEmail: actorEmail,
	}
	t.SubmittedAt = now.Now()
	if raw, err := json.Marshal(m); err == nil {
		t.Manifest = raw
	}
	if env, err := json.Marshal(m.Task.Env); err == nil {
		t.Env = env
	}
	var secretEnv []map[string]string
	for name, ref := range m.Task.Secrets {
		secretEnv = append(secretEnv, map[string]string{"name": name, "secret_ref": ref})
	}
	// 平台默认绑定的凭据与提交体给的一起落在 tasks.secret_env（执行层按它渲染 secretKeyRef）；
	// source=platform 标记"提交体没给"，读取端据此不回显位置（07 §2.3）。tasks.manifest 仍是提交原文。
	defaultNames := make([]string, 0, len(defaultSecrets))
	for name, ref := range defaultSecrets {
		secretEnv = append(secretEnv, map[string]string{
			"name": name, "secret_ref": ref, "source": SecretSourcePlatform,
		})
		defaultNames = append(defaultNames, name)
	}
	sort.Strings(defaultNames)
	if raw, err := json.Marshal(secretEnv); err == nil {
		t.SecretEnv = raw
	}

	p := &Pipeline{Task: t, DefaultSecrets: defaultNames}

	// 外接模式：静态端点（"序号 0 的导出"）+ 全部 runner 的 endpoint_key。
	if m.Task.Service != nil {
		ep := domain.EndpointFromManifest(m.Task.Service.URL, m.Task.Service.ModelName, m.Task.Service.ModelPath)
		p.Endpoint = &ep
		if raw, err := json.Marshal(ep); err == nil {
			t.Endpoint = raw
		}
	}

	// 部署模式：冻结 runner 引用（deploy 块与 tests[] 同构；release_name 由平台派生，D-44）。
	if m.Task.Deploy != nil && deploySpec != nil {
		sum := sha256.Sum256([]byte(m.Task.Deploy.Input))
		p.DeployDoc = &domain.DeployDoc{
			Runner:     deploySpec.Name,
			Version:    deploySpec.Version,
			Input:      m.Task.Deploy.Input,
			SpecDigest: hex.EncodeToString(sum[:]),
			// 提交者片段进 release 名（issue #310：userName 合法进 podName）。这是
			// attempt 1 的预览值——runner 按 D-44 同式逐 attempt 派生，快照随执行刷新
			//（deploystate.Project 注释），FindTaskIDByReleaseName 读刷新后的值。
			ReleaseName: domain.ReleaseNameWithUser(taskID, 1, actorEmail, actor),
		}
		if raw, err := json.Marshal(p.DeployDoc); err == nil {
			t.Deploy = raw
		}
	}

	// 注入行的执行时限：平台 CHECK 上限（2592000，30 天）。**部署总窗口（AG_DEPLOY_TIMEOUT，默认 72h，
	// K-6）不占本列**——role=deploy 的到期判定、Job activeDeadlineSeconds 与注入 runner 的
	// AG_DEPLOY_TIMEOUT 都按窗口走（Config.DeployTimeout，见 job.go jobTimeoutSeconds /
	// orchestrator.go deployWindowSeconds）。
	injectedTimeout := a.MaxTimeoutSeconds

	rows := make([]ResolvedRunner, 0, len(users)+3)
	runners := make([]*store.RunnerRun, 0, len(users)+3)
	inputs := make([]InputFile, 0, len(users)+2)
	seq := 0
	addRow := func(name string, spec domain.RunnerSpec, profile string, injected bool, timeout int, onFailure string, rowEnv map[string]string) {
		seq++
		format := firstNonEmpty(spec.InputFormat, domain.InputFormatJSONL)
		inputRef := artifactpath.InputDir(name) + "/"
		var envDefaults map[string]string
		for key, decl := range spec.Env {
			if decl.Default != "" {
				if envDefaults == nil {
					envDefaults = map[string]string{}
				}
				envDefaults[key] = decl.Default
			}
		}
		rows = append(rows, ResolvedRunner{
			Seq: seq, Name: name, Runner: spec.Name, Version: spec.Version,
			Role: spec.Role, Injected: injected, Profile: profile,
			TimeoutSeconds: timeout, OnFailure: onFailure,
			InputFile: domain.InputFileName(format), InputFormat: format,
			Entry: spec.Entry, Resources: spec.Resources, Mounts: spec.Mounts,
			Exports: spec.Exports, Consumes: spec.Consumes, InputRef: inputRef,
			EnvDefaults: envDefaults, Env: rowEnv,
		})
		runners = append(runners, &store.RunnerRun{
			TaskID:            taskID,
			AttemptNo:         1,
			Seq:               seq,
			Name:              name,
			RunnerName:        spec.Name,
			RunnerVersion:     spec.Version,
			Role:              spec.Role,
			ImageRef:          spec.Image,
			Profile:           profile,
			InputRef:          inputRef,
			OnFailure:         onFailure,
			TimeoutSeconds:    timeout,
			Status:            string(domain.RunnerPending),
			Env:               envJSONOrNil(rowEnv),
			EndpointKey:       endpointKeyOf(p.Endpoint),
			EndpointExclusive: spec.Concurrency.EndpointExclusive,
		})
	}

	// clean 注入判据：deploy runner 的 runner.yaml 声明了 clean_runner（deploy/clean
	// 解耦裁决——clean 配对由 runner 自己声明，平台不按名字特判；existing-deploy 等不
	// 声明的 deploy runner 无 clean 阶段）。
	cleanRunnerName := ""
	if deploySpec != nil {
		cleanRunnerName = deploySpec.CleanRunner
	}

	// 1. 有部署 → 按提交体的 runner 引用注入 deploy 行（C-5.3.1；seq=1）。
	//    行名 = 解析出的 runner 名（平台不感知具体名字）；输入 = deploy.input 原文，
	//    格式 = 该 runner 的 input_format（genet-deploy: yaml、existing-deploy: jsonl）。
	if m.Task.Deploy != nil && deploySpec != nil {
		addRow(deploySpec.Name, *deploySpec, firstUserProfile(m), true, injectedTimeout, domain.OnFailureAbortTask, nil)
		inputs = append(inputs, InputFile{Seq: len(rows), Name: deploySpec.Name,
			Format:  firstNonEmpty(deploySpec.InputFormat, domain.InputFormatJSONL),
			Content: m.Task.Deploy.Input})
	}

	// 2. precheck 注入（auto：注册表唯一 pre_check；显式对象；off 不注入）。
	if precheck.inject && precheck.runner != nil {
		spec := *precheck.runner
		input := ""
		timeout := a.DefaultTimeoutSeconds
		if precheck.fromManifest != nil {
			input = precheck.fromManifest.Input
			if precheck.fromManifest.TimeoutSeconds > 0 {
				timeout = precheck.fromManifest.TimeoutSeconds
			}
		}
		profile := precheck.profile
		if profile == "" {
			profile = firstUserProfile(m)
		}
		addRow(InjectedPrecheckName, spec, profile, true, timeout, domain.OnFailureAbortTask, nil)
		inputs = append(inputs, InputFile{Seq: len(rows), Name: InjectedPrecheckName,
			Format: firstNonEmpty(spec.InputFormat, domain.InputFormatJSONL), Content: input})
	}

	// 3. 用户 runners（仅 test / 显式 pre_check，C-5.2）。
	for i := range users {
		u := users[i]
		timeout := u.in.TimeoutSeconds
		if timeout <= 0 {
			timeout = a.DefaultTimeoutSeconds
		}
		rowSpec := u.spec
		rowSpec.Resources = u.resources
		addRow(u.rowName, rowSpec, u.in.Execution.Profile, false, timeout, runnerOnFailure(u), u.in.Env)
		inputs = append(inputs, InputFile{Seq: len(rows), Name: u.rowName,
			Format: firstNonEmpty(u.spec.InputFormat, domain.InputFormatJSONL), Content: u.in.Input})
	}

	// 4. deploy runner 声明了 clean_runner → 按 seq=last+1 注入 clean 行（finally，C-5.7）。
	//    未声明（如 existing-deploy）不注入：无可拆除对象。
	if cleanRunnerName != "" {
		spec, err := a.Catalog.Resolve(ctx, cleanRunnerName, "")
		if err != nil {
			return nil, domain.NewFailureError(domain.CodeRunnerInvalid,
				fmt.Sprintf("clean_runner %q 不在注册表中（检查 %s 的 runner.yaml 声明与 AG_RUNNERS_DIR 扫描）",
					cleanRunnerName, deploySpec.Name), nil)
		}
		if spec.Role != domain.RoleClean {
			return nil, domain.NewFailureError(domain.CodeRunnerInvalid,
				fmt.Sprintf("clean_runner %q 的角色是 %s，必须是 role=clean 的 Runner", spec.Name, spec.Role), nil)
		}
		addRow(spec.Name, spec, firstUserProfile(m), true, injectedTimeout, domain.OnFailureAbortTask, nil)
	}

	p.Inputs = inputs
	p.Runners = runners
	p.Resolved = ResolvedSnapshot{
		SchemaVersion: "2.0",
		Precheck: ResolvedPrecheck{
			Injected: precheck.inject,
			Runner:   runnerNameOf(precheck.runner),
			Version:  runnerVersionOf(precheck.runner),
		},
		Runners: rows,
	}
	if raw, err := json.Marshal(p.Resolved); err == nil {
		t.Resolved = raw
	}
	return p, nil
}

// runnerOnFailure 返回用户 runner 的最终 on_failure（已通过"不得弱化"校验）。
func runnerOnFailure(u resolvedUser) string {
	if u.in.OnFailure != "" {
		return u.in.OnFailure
	}
	return firstNonEmpty(u.spec.OnFailure, domain.OnFailureContinue)
}

func endpointKeyOf(ep *domain.Endpoint) *string {
	if ep == nil || ep.Key == "" {
		return nil
	}
	v := ep.Key
	return &v
}

// validEnvName 校验 runner 级 env 的键名（issue #246）：[A-Za-z_][A-Za-z0-9_]*，≤128。
func validEnvName(k string) bool {
	if k == "" || len(k) > 128 {
		return false
	}
	for i, r := range k {
		ok := r == '_' || (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9' && i > 0)
		if !ok {
			return false
		}
	}
	return true
}

// MaxRunnerEnvValueBytes 是 runner 级 env 单值上限（env 是配置不是数据，防滥用即可）。
const MaxRunnerEnvValueBytes = 4096

// envJSONOrNil 把 runner 级 env 序列化成落库字节（nil/空 → nil）。
func envJSONOrNil(env map[string]string) []byte {
	if len(env) == 0 {
		return nil
	}
	raw, err := json.Marshal(env)
	if err != nil {
		return nil
	}
	return raw
}

func runnerNameOf(spec *domain.RunnerSpec) string {
	if spec == nil {
		return ""
	}
	return spec.Name
}

func runnerVersionOf(spec *domain.RunnerSpec) string {
	if spec == nil {
		return ""
	}
	return spec.Version
}
