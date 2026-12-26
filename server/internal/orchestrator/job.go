package orchestrator

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/report"
	"github.com/ucm-system/testplane/server/internal/store"
)

// Job 渲染（C-8.5 / 附录 B spec 2.0）：runner 执行记录 → ports.JobSpec。
//
// env 的注入通道只有一套（D-71）：
//  1. 外接模式：Manifest service 三元组 → AG_SERVED_URL / AG_SERVED_MODEL_NAME / AG_MODEL_PATH
//     （"序号 0 的导出"）；
//  2. 部署模式：service-deploy 成功后收割的 exports 提供同一组 key；
//  3. 任意上游 runner 的 exports（succeeded 且词法合格才收割，C-5.4）；
//  4. Task 级 env（明文）与 secrets（secret_env 引用注入，不落 exports）；
//  5. 元信息 env：AG_TASK_ID / AG_ATTEMPT / AG_RUNNER_SEQ / AG_PARAMS_FILE / AG_OUTPUT_DIR 恒注入；
//     任务身份 env：AG_TASK_SUBMITTED_BY（提交者原文）/ AG_TASK_USER_LABEL（脱敏 label
//     value，#310 审计）恒注入。
//
// 冲突处理：按管道线性顺序合并，**后到者不覆盖先到者**（管道序即优先级，C-8.5）。

// 平台元信息 env 的固定键（附录 B：env 全 AG_*）。
const (
	EnvTaskID     = "AG_TASK_ID"
	EnvAttempt    = "AG_ATTEMPT"
	EnvRunnerSeq  = "AG_RUNNER_SEQ"
	EnvParamsFile = "AG_PARAMS_FILE"
	EnvOutputDir  = "AG_OUTPUT_DIR"
)

// 任务身份 env（issue #310 审计）：提交者原文 + 脱敏后的 K8s label value。Genet 部署侧
// 可用它们给工作负载打身份标签（诉求 1/2 需 Genet OpenAPI 支持 labels 字段后接线），
// deploy-state / 日志侧立即可用。原文勿当 label value 用——':' 不在 K8s label value
// 合法集；打标签用 AG_TASK_USER_LABEL（domain.SanitizeLabelValue 的产物）。
const (
	EnvTaskSubmittedBy = "AG_TASK_SUBMITTED_BY" // 原文，如 user:u1234567（审计/annotation 用）
	EnvUserLabel       = "AG_TASK_USER_LABEL"   // 脱敏 label value，如 u1234567（工号，不可变）
	// 邮箱链路（issue #334）：Pod 名/命名 slug 的来源。EMAIL 原文（审计）；SLUG 是
	// 脱敏后的邮箱前缀（genet-deploy 1.0.17 起 release 名回退公式用它）。
	EnvTaskUserEmail = "AG_TASK_USER_EMAIL"
	EnvUserSlug      = "AG_TASK_USER_SLUG"
	// EnvDeployReleaseName 是部署 release 名的**平台权威值**（冻结在 tasks.deploy，
	// issue #334 建议路径 (a)）：runner 优先用它、缺失再回退自算公式——杜绝「平台冻结值
	// ≠ runner 自算值」的重试漂移。role=deploy 与 role=clean 都注入（clean 用同一个
	// 冻结值拆除，issue #440：deploy 被跳过时也能命中带提交者片段的真实 release 名）。
	EnvDeployReleaseName = "AG_DEPLOY_RELEASE_NAME"
)

// 服务公共参数（§5.4.1 固定名，禁止 AG_BASE_URL 变体）。
const (
	EnvServedURL       = "AG_SERVED_URL"
	EnvServedModelName = "AG_SERVED_MODEL_NAME"
	EnvModelPath       = "AG_MODEL_PATH"
	EnvDeployRef       = "AG_DEPLOY_REF"
)

// taskDir 返回 controller 侧可见的 Task 目录：<storage-root>/<task_id>。
func (s *Scheduler) taskDir(taskID string) string {
	root := strings.TrimRight(strings.ReplaceAll(s.cfg.StorageRoot, "\\", "/"), "/")
	return root + "/" + taskID
}

// runnerDir 返回执行记录的输出目录。首个（也是当前唯一）Task 用可读名称；旧 attempt 保留兼容布局。
func (s *Scheduler) runnerDir(taskID string, attemptNo, seq int, artifactName ...string) string {
	if attemptNo == 1 && len(artifactName) > 0 && artifactName[0] != "" {
		return s.taskDir(taskID) + "/" + artifactpath.RunnerDir(artifactName[0])
	}
	return fmt.Sprintf("%s/attempts/%d/runners/%d", s.taskDir(taskID), attemptNo, seq)
}

// relRunnerDir 返回相对 Task 目录的执行记录输出目录（引用落库用）。
func relRunnerDir(attemptNo, seq int, artifactName ...string) string {
	if attemptNo == 1 && len(artifactName) > 0 && artifactName[0] != "" {
		return artifactpath.RunnerDir(artifactName[0])
	}
	return fmt.Sprintf("attempts/%d/runners/%d", attemptNo, seq)
}

// refIfFile 报告 <runnerDir>/<name> 真实存在时的落库引用；缺失返回空串（落库 NULL，不造死链）。
func (s *Scheduler) refIfFile(k domain.RunnerKey, name string, artifactName ...string) string {
	if s.cfg.StorageRoot == "" {
		return ""
	}
	p := s.runnerDir(k.TaskID, k.AttemptNo, k.Seq, artifactName...) + "/" + name
	if st, err := os.Stat(p); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
		return relRunnerDir(k.AttemptNo, k.Seq, artifactName...) + "/" + name
	}
	return ""
}

func (s *Scheduler) logRefIfFile(k domain.RunnerKey, artifactName ...string) string {
	return s.refIfFile(k, "logs/"+AttemptLogFileName, artifactName...)
}

// runnerDef 是执行记录的冻结渲染输入（tasks.resolved 的 rows[seq] 子集）。
// 提交时由 assemble 写进 resolved 快照；渲染 Job / 输入文件名都从它读（冻结不回查注册表）。
type runnerDef struct {
	Entry       []string               `json:"entry"`
	InputFormat string                 `json:"input_format"`
	Resources   domain.ResourceRequest `json:"resources"`
	Mounts      []domain.MountSpec     `json:"mounts"`
	// EnvDefaults 是 runner.yaml env 声明的非敏感缺省值（key→default；§12.4）。
	// 渲染时在 Task env / 上游 exports 之后注入（先到者胜，不覆盖显式来源）。
	EnvDefaults map[string]string `json:"env_defaults"`
}

// runnerDefFor 取执行记录的冻结渲染输入：按 seq 精确命中 tasks.resolved 的行；
// 泄漏重放行（service-clean-replay 的 seq = maxSeq+1，不在提交期冻结的
// resolved.runners[] 里，issue #446）回退到同角色 + 同 Runner 的原冻结行。
// 仍只读冻结快照，不回查注册表；缺失时回退空值（历史 Task 可能没有该子结构）。
func runnerDefFor(t *store.Task, rr *store.RunnerRun) runnerDef {
	var doc struct {
		Rows []runnerDefRow `json:"runners"`
	}
	_ = json.Unmarshal(t.Resolved, &doc)
	for _, r := range doc.Rows {
		if r.Seq == rr.Seq {
			return r.def()
		}
	}
	if rr.Role == domain.RoleClean {
		for _, r := range doc.Rows {
			if r.Role == domain.RoleClean && r.Runner == rr.RunnerName {
				return r.def()
			}
		}
		for _, r := range doc.Rows {
			if r.Role == domain.RoleClean {
				return r.def()
			}
		}
	}
	return runnerDef{}
}

func (r runnerDefRow) def() runnerDef {
	return runnerDef{
		Entry:       r.Entry,
		InputFormat: r.InputFormat,
		Resources:   r.Resources,
		Mounts:      r.Mounts,
		EnvDefaults: r.EnvDefaults,
	}
}

type runnerDefRow struct {
	Seq         int                    `json:"seq"`
	Runner      string                 `json:"runner,omitempty"`
	Role        string                 `json:"role,omitempty"`
	Entry       []string               `json:"entry,omitempty"`
	InputFormat string                 `json:"input_format,omitempty"`
	Resources   domain.ResourceRequest `json:"resources,omitempty"`
	Mounts      []domain.MountSpec     `json:"mounts,omitempty"`
	EnvDefaults map[string]string      `json:"env_defaults,omitempty"`
}

// buildJobSpec 把执行记录渲染成 ports.JobSpec（附录 B spec 2.0；args 恒空数组，D-66）。
func (s *Scheduler) buildJobSpec(ctx context.Context, rr *store.RunnerRun, jobID string) (ports.JobSpec, error) {
	k := rr.Key()
	t, err := s.st.Tasks.Get(ctx, nil, k.TaskID)
	if err != nil {
		return ports.JobSpec{}, err
	}
	def := runnerDefFor(t, rr)

	// 输入文件：attempts/<n>/input/<seq>/params.<ext>（每 runner 一个子目录、互不可见，E-Q8）。
	inputFile := ""
	inputDir := ""
	if rr.InputRef != "" {
		inputDir = s.taskDir(k.TaskID) + "/" + strings.TrimRight(rr.InputRef, "/")
		inputFile = inputDir + "/" + domain.InputFileName(firstNonEmpty(def.InputFormat, domain.InputFormatJSONL))
	}

	env, secretEnv, err := s.renderRunnerEnv(ctx, t, rr, inputFile)
	if err != nil {
		return ports.JobSpec{}, err
	}

	artifactName := artifactpath.NameForLayout(rr.AttemptNo, rr.InputRef, rr.Name)
	outputDir := s.runnerDir(k.TaskID, k.AttemptNo, k.Seq, artifactName)

	labels := map[string]string{
		"argus.io/task":       k.TaskID,
		"argus.io/attempt":    fmt.Sprintf("%d", k.AttemptNo),
		"argus.io/runner-seq": fmt.Sprintf("%d", k.Seq),
	}

	return ports.JobSpec{
		SpecVersion:          ports.JobSpecVersion2,
		JobID:                jobID,
		TaskID:               k.TaskID,
		AttemptNo:            k.AttemptNo,
		Seq:                  k.Seq,
		UserFragment:         domain.RunnerNameFragment(t.SubmittedEmail, t.SubmittedBy),
		RunnerName:           rr.RunnerName,
		ArtifactName:         artifactName,
		RunnerVersion:        rr.RunnerVersion,
		Role:                 rr.Role,
		Image:                rr.ImageRef,
		Command:              def.Entry,
		Env:                  env,
		SecretEnv:            secretEnv,
		Namespace:            s.cfg.Namespace,
		Labels:               labels,
		Resources:            def.Resources,
		Mounts:               def.Mounts,
		SharedMounts:         s.effectiveSharedMounts(ctx, rr.Profile),
		SharedMountsDisabled: s.cfg.SharedMountsDisabledProfiles[rr.Profile],
		OutputDir:            outputDir,
		InputDir:             inputDir,
		StoragePVC:           s.cfg.StoragePVC,
		TimeoutSeconds:       s.jobTimeoutSeconds(rr),
	}, nil
}

// jobTimeoutSeconds 是渲染 Job 时用的执行时限：role=deploy 用**部署总窗口**
// （AG_DEPLOY_TIMEOUT 投影，默认 72h，K-6），其余用该行冻结的 timeout_seconds。
// deploy 行的 timeout_seconds 受列 CHECK 限制只能 ≤24h（03 §4.2），而 K8s 侧
// activeDeadlineSeconds 必须与平台 watchdog 同一个窗口，否则 Job 会先被 K8s 杀掉、
// 窗口实际到不了 72h。
func (s *Scheduler) jobTimeoutSeconds(rr *store.RunnerRun) int {
	if rr.Role == domain.RoleDeploy {
		if w := s.deployWindowSeconds(); w > 0 {
			return w
		}
	}
	return rr.TimeoutSeconds
}

// effectiveSharedMounts 解析本次渲染实际生效的平台级共享挂载（D-65）：
// 优先 DB（SharedMountsFn），失败回落静态种子；不缓存，管理面写入下一次渲染即生效。
func (s *Scheduler) effectiveSharedMounts(ctx context.Context, profile string) []domain.SharedMountSpec {
	shared := s.cfg.SharedMounts
	if s.cfg.SharedMountsFn != nil {
		got, err := s.cfg.SharedMountsFn(ctx)
		if err != nil {
			s.logf("orchestrator: WARN read shared_mounts failed, fallback to seed: %v", err)
		} else {
			shared = got
		}
	}
	if s.cfg.SharedMountsDisabledProfiles[profile] {
		s.logf("orchestrator: profile %s disables unified shared mounts (D-63), not injected", profile)
		return nil
	}
	return shared
}

// renderRunnerEnv 合成本次执行记录的 env（C-8.5 的 5 条来源，先到者胜）。
func (s *Scheduler) renderRunnerEnv(ctx context.Context, t *store.Task, rr *store.RunnerRun, inputFile string) (map[string]string, []ports.SecretEnvRef, error) {
	k := rr.Key()
	env := map[string]string{}
	put := func(key, val string) {
		if _, exists := env[key]; !exists {
			env[key] = val
		}
	}

	// 0. runner 级 env（issue #246）：只对本行生效，提交时冻结在 runner_runs.env。
	//    优先级高于 task.env（本行意图更具体）、低于平台强制注入的 AG_*（buildEnv 最后覆写）。
	var runnerEnv map[string]string
	if len(rr.Env) > 0 {
		if err := json.Unmarshal(rr.Env, &runnerEnv); err != nil {
			return nil, nil, fmt.Errorf("orchestrator: parse runner env %s/%d/%d: %w", k.TaskID, k.AttemptNo, k.Seq, err)
		}
	}
	for key, val := range runnerEnv {
		put(key, val)
	}

	// 1. Task 级 env（明文；提交时冻结在 tasks.env）。
	var taskEnv map[string]string
	if len(t.Env) > 0 {
		if err := json.Unmarshal(t.Env, &taskEnv); err != nil {
			return nil, nil, fmt.Errorf("orchestrator: parse task env %s: %w", k.TaskID, err)
		}
	}
	for key, val := range taskEnv {
		put(key, val)
	}

	// 2. "序号 0 的导出"：外接模式静态 service 三元组，部署模式 service-deploy 的收割值。
	//    tasks.endpoint 在提交（service）或收割（deploy）后回填，这里统一投影。
	var ep domain.Endpoint
	if len(t.Endpoint) > 0 {
		_ = json.Unmarshal(t.Endpoint, &ep)
	}
	if ep.BaseURL != "" {
		put(EnvServedURL, ep.BaseURL)
	}
	if ep.ModelName != "" {
		put(EnvServedModelName, ep.ModelName)
	}
	if ep.ModelPath != "" {
		put(EnvModelPath, ep.ModelPath)
	}
	if ep.DeployRef != "" {
		put(EnvDeployRef, ep.DeployRef)
	}

	// 3. 上游 runner 的收割 exports（按 seq 升序读落档文件，先到者胜）。
	if s.cfg.StorageRoot != "" {
		runs, err := s.st.RunnerRuns.ListByAttempt(ctx, nil, k.TaskID, k.AttemptNo)
		if err != nil {
			return nil, nil, err
		}
		for _, up := range runs {
			if up.Seq >= k.Seq || up.ExportsRef == nil || *up.ExportsRef == "" {
				continue
			}
			raw, rerr := osReadFile(s.taskDir(k.TaskID) + "/" + *up.ExportsRef)
			if rerr != nil {
				continue // 落档缺失不算失败（历史 attempt 只读，重试后新目录自会生成）
			}
			kvs, perr := report.ParseExportsEnv(string(raw))
			if perr != nil {
				continue // 收割时已词法校验过；这里读到脏文件只跳过
			}
			for _, kv := range kvs {
				if _, exists := env[kv.Key]; exists {
					// 后到者不覆盖先到者（管道序即优先级，C-8.5 第 2 条）。
					s.logf("orchestrator: WARN export_override_rejected: key %s from seq %d rejected (already provided by an upstream runner)", kv.Key, up.Seq)
					continue
				}
				env[kv.Key] = kv.Value
			}
		}
	}

	// 4. Secret 引用（不落 exports、不进明文 env；§12.4）。
	var refs []map[string]string
	if len(t.SecretEnv) > 0 {
		if err := json.Unmarshal(t.SecretEnv, &refs); err != nil {
			return nil, nil, fmt.Errorf("orchestrator: parse task secret_env %s: %w", k.TaskID, err)
		}
	}
	var secretEnv []ports.SecretEnvRef
	for _, r := range refs {
		secretEnv = append(secretEnv, ports.SecretEnvRef{Name: r["name"], SecretRef: r["secret_ref"]})
	}

	// 5. 元信息 env（附录 B 恒注入）。
	put(EnvTaskID, k.TaskID)
	put(EnvAttempt, fmt.Sprintf("%d", k.AttemptNo))
	put(EnvRunnerSeq, fmt.Sprintf("%d", k.Seq))
	if inputFile != "" {
		// AG_PARAMS_FILE 必须是**容器内**路径（附录 B：/workspace/input/params.<ext>），
		// inputFile 是 controller 侧 <storage-root>/...（挂载源），不能透传给 runner。
		def := runnerDefFor(t, rr)
		format := firstNonEmpty(def.InputFormat, domain.InputFormatJSONL)
		put(EnvParamsFile, "/workspace/input/"+domain.InputFileName(format))
	}
	put(EnvOutputDir, "/workspace/output")

	// 5b. 任务身份（issue #310 审计）：提交者原文 + 脱敏 label value，恒注入。AG_ 前缀是
	// 平台保留键（提交期拒绝 task/runner env 使用，assemble.go），这里不会被用户值抢注；
	// SubmittedBy 为空（外接/本地）时脱敏值回落 unknown，不炸注入。Genet 侧工作负载
	// 标签（诉求 1/2）等 OpenAPI 支持 labels 字段后由 runner 接线，两个 env 先行落地。
	put(EnvTaskSubmittedBy, t.SubmittedBy)
	put(EnvUserLabel, domain.SanitizeLabelValue(t.SubmittedBy))
	// 邮箱链路（issue #334）：EMAIL 原文恒注入（空=服务账号/Agent）；SLUG 空=不注入
	// （runner 的 release 公式回退工号片段，与平台冻结值一致）。
	put(EnvTaskUserEmail, t.SubmittedEmail)
	if slug := domain.UserSlug(t.SubmittedEmail); slug != "" {
		put(EnvUserSlug, slug)
	}

	// 6. 部署总窗口（K-6 / §9.3「超窗」）：role=deploy 注入 AG_DEPLOY_TIMEOUT（**秒**——
	// runner 侧按整数秒读，缺省 259200）。**必须排在 runner.yaml env.default 之前**：
	// `put` 是先到者胜，而平台窗口是权威值——晚注入的话，某个 deploy runner 只要在
	// runner.yaml 里给这个键写了 default，operator 改配置就静默失效。
	if rr.Role == domain.RoleDeploy {
		if w := s.deployWindowSeconds(); w > 0 {
			put("AG_DEPLOY_TIMEOUT", strconv.Itoa(w))
		}
	}

	// 7. 管理员维护的通用 env 兜底（AG_RUNNER_ENV_DEFAULTS_JSON，非敏感）：所有角色
	//    生效，优先级低于 Task/runner env 与上游 exports，高于 runner.yaml env default。
	//    常用于 swe-bench-service URL 等不随 Task 变化的配置（chart 根据
	//    sweBenchService.namespace 生成），用户创建 Task 时不感知/不用填写。
	for key, val := range s.cfg.RunnerEnvDefaults {
		put(key, val)
	}
	// runner.yaml env default（所有角色）：Task env / 平台管理员默认已先 put，
	// 这里只作为最低优先级的缺省值；例：swe-bench 的默认 service URL。
	def := runnerDefFor(t, rr)
	for key, val := range def.EnvDefaults {
		put(key, val)
	}
	// Genet 接入点（§9.1、§12.4）：deploy/clean 解耦后的取值链（先到者胜）——
	//    Task env > 上游 exports > 管理员默认 > runner.yaml env default
	//    （如 mock-deploy 的 fake-genet 接入点）> 平台配置（AG_GENET_BASE_URL，兜底）。
	//    平台自身不直连 Genet（D-70），这里只是把接入点透传给 deploy/clean 角色；
	//    平台不感知 "genet"/"mock" 名字——接哪个端点完全由 env 声明与 Task env 决定。
	if rr.Role == domain.RoleDeploy || rr.Role == domain.RoleClean {
		if s.cfg.GenetBaseURL != "" {
			put("AG_GENET_BASE_URL", s.cfg.GenetBaseURL)
		}
	}
	// 8. 部署 release 名的平台权威值（issue #334 建议路径 (a)）：冻结在 tasks.deploy
	//    （assemble 时 ReleaseNameWithUser 派生）。genet-deploy 1.0.17 起优先用它、缺失
	//    再回退自算公式——杜绝「平台冻结值 ≠ runner 自算值」的重试漂移（恢复场景 GET
	//    与重试场景 POST 都按这个名找 release，权威值是唯一可靠锚点）。deploy 与 clean
	//    都注入（issue #440）：deploy 被 skip/canceled 时没有 AG_DEPLOY_REF 导出，
	//    clean 靠它拆除真实 release 名（带提交者片段），不再落到不带片段的兜底名。
	if (rr.Role == domain.RoleDeploy || rr.Role == domain.RoleClean) && t.Deploy != nil {
		var doc struct {
			ReleaseName string `json:"release_name"`
		}
		if err := json.Unmarshal(t.Deploy, &doc); err == nil && doc.ReleaseName != "" {
			put(EnvDeployReleaseName, doc.ReleaseName)
		}
	}
	return env, secretEnv, nil
}

// ---- 文件小工具（temp + rename 原子落盘）----------------------------------

func osReadFile(path string) ([]byte, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return b, nil
}

// osWriteFileAtomic 原子写文件：先写 <path>.tmp 再 rename（读者永远看到完整快照）。
func osWriteFileAtomic(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o770); err != nil {
		return err
	}
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}
