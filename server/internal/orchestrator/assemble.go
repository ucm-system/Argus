package orchestrator

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"

	"sigs.k8s.io/yaml"

	"github.com/ucm-system/testplane/server/internal/domain"
)

const (
	InjectedPrecheckName = "precheck"
)

// Manifest 是提交体（openapi TaskManifest；顶层嵌套 task:，D-40）。
type Manifest struct {
	Task TaskBody `json:"task"`
}

// TaskBody 是 Manifest 的 task: 内容（deploy XOR service，D-27）。
type TaskBody struct {
	// Name 可选（D-78）：展示用，≤200 字符（D-58）；缺省由平台取 Task ID 作为名称。
	Name     string            `json:"name"`
	Deploy   *DeployManifest   `json:"deploy,omitempty"`
	Service  *ServiceManifest  `json:"service,omitempty"`
	Precheck json.RawMessage   `json:"precheck,omitempty"`
	Env      map[string]string `json:"env,omitempty"`
	Secrets  map[string]string `json:"secrets,omitempty"`
	Runners  []RunnerInput     `json:"runners"`
}

// DeployManifest 是部署模式的提交：**runner 引用**（与 tests[] 同构，deploy/clean 解耦
// 裁决）。平台按 runner+version 从注册表解析出 role=deploy 的 Runner 注入为 seq=1；
// clean 是否注入由该 runner runner.yaml 的 clean_runner 声明决定，提交体不出现 clean。
type DeployManifest struct {
	Runner  string `json:"runner"`          // deploy 角色的 runner 名（如 genet-deploy / mock-deploy / existing-deploy）
	Version string `json:"version"`         // 语义化版本（与 tests[] 同构，必填）
	Input   string `json:"input,omitempty"` // 该 runner 的输入原文（yaml/jsonl 按 runner.yaml input_format）
}

// ServiceManifest 是外接模式（"序号 0 的导出"，§10.3）。
type ServiceManifest struct {
	URL       string `json:"url"`
	ModelName string `json:"model_name,omitempty"`
	ModelPath string `json:"model_path,omitempty"`
}

// RunnerInput 是 runners[] 一项（没有 args / retry / cleanup.policy，D-66/D-69/D-70）。
type RunnerInput struct {
	// Name 可选（D-78）：同 Task 内唯一（用户名冲突仍拒绝）；缺省按解析出的注册表
	// Runner 名派生执行行名（defaultRunnerRowName）。
	Name           string        `json:"name"`
	Runner         string        `json:"runner"`
	Version        string        `json:"version"`
	Execution      ExecutionSpec `json:"execution"`
	Input          string        `json:"input,omitempty"`
	OnFailure      string        `json:"on_failure,omitempty"`
	TimeoutSeconds int           `json:"timeout_seconds,omitempty"`
	// Env 是 runner 级环境变量（issue #246，可选）：只对本行生效，优先级高于
	// task.env、低于平台强制注入的 AG_*。键不得用 AG_ 前缀（平台保留，§12.4）。
	Env map[string]string `json:"env,omitempty"`
	// Resources 是可选的行级资源覆盖（issue #285）：只能高于 runner.yaml 默认值，
	// 不允许降低；当前支持 cpu / memory / shm，不允许覆盖 gpu。未给的字段沿用默认。
	Resources *domain.ResourceRequest `json:"resources,omitempty" yaml:"resources,omitempty"`
}

// ExecutionSpec 是执行环境引用（只能引用已登记 Profile）。
type ExecutionSpec struct {
	Profile string `json:"profile"`
}

// PrecheckSpec 是 precheck 的显式对象形态（C-5.2）。
type PrecheckSpec struct {
	Runner         string        `json:"runner"`
	Version        string        `json:"version"`
	Execution      ExecutionSpec `json:"execution"`
	Input          string        `json:"input,omitempty"`
	OnFailure      string        `json:"on_failure,omitempty"`
	TimeoutSeconds int           `json:"timeout_seconds,omitempty"`
}

// Catalog 是组装对 Runner 注册表的只读依赖（registry.Registry 直接满足）。
type Catalog interface {
	Resolve(ctx context.Context, name, version string) (domain.RunnerSpec, error)
	List(ctx context.Context, role string, includeOrphaned bool) ([]domain.RunnerSpec, error)
}

// Assembler 把 Manifest 组装成线性管道（api submit / dry-run 共用）。
type Assembler struct {
	Catalog Catalog
	// ProfileExists / SecretExists 是引用校验依赖（store 提供；测试注入假实现）。
	ProfileExists func(ctx context.Context, name string) (bool, error)
	SecretExists  func(ctx context.Context, name string) (bool, error)
	// SecretRefLookup 返回已登记凭据引用的位置（secret_refs 的一行）；未登记时 ok=false。
	// 平台默认绑定用：Runner 声明的必填 secret 环境变量在 Task 里没给时，按同名登记项绑定。
	// 可选依赖——没接线时没有默认绑定（必填检查照旧报 ENV_MISSING）。
	SecretRefLookup func(ctx context.Context, name string) (SecretRefLocation, bool, error)
	// RunnerNamespace 是 Runner Job 所在命名空间。Secret 只能同命名空间引用：登记项指向
	// 别的命名空间时不做默认绑定，报出原因而不是让 Job 卡在 CreateContainerConfigError。
	// 为空时不校验登记项的命名空间。
	RunnerNamespace string
	// DefaultTimeoutSeconds 是未显式给 timeout 时的平台默认（AG_RUNNER_TIMEOUT）。
	DefaultTimeoutSeconds int
	// MaxTimeoutSeconds 是覆盖上限（AG_RUNNER_TIMEOUT_MAX，默认 30d；
	// 同时是 task_runners.timeout_seconds 的 CHECK 上限）。
	MaxTimeoutSeconds int
	// MaxRunners 是单 Task runner 数上限（AG_TASK_MAX_RUNNERS）。
	MaxRunners int
}

func (a *Assembler) defaults() {
	if a.DefaultTimeoutSeconds <= 0 {
		a.DefaultTimeoutSeconds = 7 * 86400
	}
	if a.MaxTimeoutSeconds <= 0 {
		a.MaxTimeoutSeconds = 30 * 86400
	}
	if a.MaxRunners <= 0 {
		a.MaxRunners = 200
	}
}

// ParseManifest 把请求体（YAML 或 JSON；同一结构）解析成 Manifest。
func ParseManifest(raw []byte) (*Manifest, error) {
	var m Manifest
	if err := yaml.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("Manifest 解析失败：%s", readableManifestParseError(err))
	}
	return &m, nil
}

// readableManifestParseError 把 yaml/json 解析器的内部类型名与 Go 字段细节改写成
// 面向提交者的字段级提示，避免把 orchestrator.Manifest 这类实现类型泄露到 API。
func readableManifestParseError(err error) string {
	msg := err.Error()
	switch {
	case (strings.Contains(msg, "cannot unmarshal") || strings.Contains(msg, "cannot parse")) &&
		(strings.Contains(msg, "orchestrator.Manifest") || strings.Contains(msg, "!!seq") || strings.Contains(msg, "!!str")):
		return "Manifest 顶层必须是对象（YAML 映射 / JSON object，包含 task 字段）"
	case strings.Contains(msg, "Go struct field"):
		field := ""
		if i := strings.Index(msg, "Go struct field "); i >= 0 {
			rest := msg[i+len("Go struct field "):]
			if j := strings.Index(rest, " of type "); j >= 0 {
				field = rest[:j]
				if k := strings.IndexByte(field, '.'); k >= 0 {
					field = field[k+1:]
				}
			}
		}
		if field != "" {
			return fmt.Sprintf("Manifest 字段 %s 的类型或格式不正确", field)
		}
		return "Manifest 字段类型或格式不正确"
	case strings.Contains(msg, "orchestrator.") || strings.Contains(msg, "Go value of type"):
		return "Manifest 结构不正确，请检查顶层 task 与各字段类型"
	default:
		return msg
	}
}

// ResolvedSnapshot 是 tasks.resolved 的 jsonb 形状（03 §4.2）。
type ResolvedSnapshot struct {
	SchemaVersion string           `json:"schema_version"`
	Precheck      ResolvedPrecheck `json:"precheck"`
	Runners       []ResolvedRunner `json:"runners"`
}

// ResolvedPrecheck 记录注入判据（precheck:"off" 时只有 injected=false）。
type ResolvedPrecheck struct {
	Injected bool   `json:"injected"`
	Runner   string `json:"runner,omitempty"`
	Version  string `json:"version,omitempty"`
}

// ResolvedRunner 是冻结后的单个 runner 解析结果（含 Job 渲染输入）。
type ResolvedRunner struct {
	Seq            int                    `json:"seq"`
	Name           string                 `json:"name"`
	Runner         string                 `json:"runner"`
	Version        string                 `json:"version"`
	Role           string                 `json:"role"`
	Injected       bool                   `json:"injected"`
	Profile        string                 `json:"profile"`
	TimeoutSeconds int                    `json:"timeout_seconds"`
	OnFailure      string                 `json:"on_failure"`
	InputFile      string                 `json:"input_file,omitempty"`
	InputFormat    string                 `json:"input_format,omitempty"`
	Entry          []string               `json:"entry,omitempty"`
	Resources      domain.ResourceRequest `json:"resources,omitempty"`
	Mounts         []domain.MountSpec     `json:"mounts,omitempty"`
	Exports        []string               `json:"exports,omitempty"`
	Consumes       []string               `json:"consumes,omitempty"`
	InputRef       string                 `json:"input_ref,omitempty"`
	// EnvDefaults 是 runner.yaml env 声明的非敏感缺省值（key→default；§12.4）。
	// Job 渲染时在 Task env / 上游 exports 之后注入（先到者胜，不覆盖显式来源）。
	EnvDefaults map[string]string `json:"env_defaults,omitempty"`
	Env         map[string]string `json:"-"` // runner 级 env（issue #246，落库进 runner_runs.env）
}

// InputFile 是输入落盘清单的一项（内容原样落盘为只读挂载源，§5.7）。
type InputFile struct {
	Seq     int
	Name    string
	Format  string
	Content string
}

// resolvedUser 是校验阶段的中间产物（Runner 规格 + 提交意图）。
type resolvedUser struct {
	spec domain.RunnerSpec
	in   *RunnerInput
	// rowName 是执行行名：用户给了 name 用之，否则按 spec.Name 派生默认（D-78）。
	rowName string
	// resources 是合并后的资源（Runner 默认 + Manifest 提高；issue #285）。
	resources domain.ResourceRequest
}

// Assemble 校验并组装线性管道。校验失败返回 *domain.ValidationError（API 层映射
// 400 VALIDATION_ERROR + detail.issues）；引用缺失返回 *domain.FailureError。
func (a *Assembler) Assemble(ctx context.Context, m *Manifest, taskID, actor, actorEmail string, now domain.Clock) (*Pipeline, error) {
	a.defaults()
	if now == nil {
		now = domain.SystemClock
	}
	ve := &domain.ValidationError{}

	// ---- 2/3/4. 结构与形态校验（C-5.1）----
	// task.name 可选（D-78）：缺省在 buildPipeline 用 Task ID 兜底；这里只在给了名字时校长度。
	if len(m.Task.Name) > 200 {
		ve.Add("task.name", domain.IssueCodeTooLong, "task.name 超过 200 字符")
	}
	if (m.Task.Deploy == nil) == (m.Task.Service == nil) {
		ve.Add("task", domain.IssueCodeDeployService, "deploy 与 service 必须二选一（两者都缺或都给都拒绝）")
	}
	if m.Task.Service != nil {
		rawURL := strings.TrimSpace(m.Task.Service.URL)
		if rawURL == "" {
			ve.Add("task.service.url", domain.IssueCodeRequired, "service.url 必填（已有服务的 base URL，如 http://host:port/v1）")
		} else if u, err := url.Parse(rawURL); err != nil ||
			(u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			ve.Add("task.service.url", domain.IssueCodeInputSyntax, "service.url 必须是合法的 http/https URL（含主机名）")
		}
	}
	if len(m.Task.Runners) > a.MaxRunners {
		return nil, domain.NewFailureError(domain.CodeTaskTooLarge,
			fmt.Sprintf("runners 超过单 Task 上限 %d", a.MaxRunners),
			map[string]any{"limit": a.MaxRunners, "actual": len(m.Task.Runners)})
	}
	if !ve.Empty() {
		return nil, ve
	}

	// deploy 块校验与解析（runner 引用：必须命中注册表中 role=deploy 的 Runner）。
	// 放在用户 runner 名校验之前：注入行保留名校验需要 deploy/clean runner 的名字。
	var deploySpec *domain.RunnerSpec
	if m.Task.Deploy != nil {
		if m.Task.Deploy.Runner == "" || m.Task.Deploy.Version == "" {
			ve.Add("task.deploy", domain.IssueCodeRequired, "deploy.runner 与 deploy.version 必填（runner 引用与 tests[] 同构）")
		} else {
			spec, err := a.Catalog.Resolve(ctx, m.Task.Deploy.Runner, m.Task.Deploy.Version)
			if err != nil {
				return nil, domain.NewFailureError(domain.CodeRunnerNotFound,
					fmt.Sprintf("deploy.runner %q@%q 不在注册表中（或不是 role=deploy 的 Runner）",
						m.Task.Deploy.Runner, m.Task.Deploy.Version),
					map[string]any{"path": "task.deploy.runner", "runner": m.Task.Deploy.Runner, "version": m.Task.Deploy.Version})
			}
			if spec.Role != domain.RoleDeploy {
				return nil, domain.NewFailureError(domain.CodeValidationError,
					fmt.Sprintf("deploy.runner %q 的角色是 %s，必须是 role=deploy 的 Runner", spec.Name, spec.Role),
					map[string]any{"path": "task.deploy.runner", "runner": spec.Name, "role": spec.Role})
			}
			deploySpec = &spec
		}
	}
	if !ve.Empty() {
		return nil, ve
	}

	// runner 名/字段级结构校验。
	// 保留名 = 平台注入行的行名：precheck（固定）+ deploy 引用的 runner 名 +
	// 其 clean_runner 声明（上面 deploy 解析后已补进集合）。
	reservedNames := map[string]bool{InjectedPrecheckName: true}
	if deploySpec != nil {
		reservedNames[deploySpec.Name] = true
		if deploySpec.CleanRunner != "" {
			reservedNames[deploySpec.CleanRunner] = true
		}
	}
	usedNames := map[string]bool{}
	for i := range m.Task.Runners {
		r := &m.Task.Runners[i]
		// name 可选（D-78）：未命名 runner 的行名在解析出注册表 Runner 名后派生；
		// 用户显式给的名字仍受唯一性与保留名约束。
		if r.Name != "" {
			if usedNames[r.Name] {
				ve.Add(fmt.Sprintf("runners[%d].name", i), domain.IssueCodeNameConflict, "name 与前面的 runner 重复")
			}
			usedNames[r.Name] = true
			if reservedNames[r.Name] {
				ve.Add(fmt.Sprintf("runners[%d].name", i), domain.IssueCodeNameConflict,
					"name %q 是平台注入行保留名，不可占用", r.Name)
			}
		}
		if r.Runner == "" || r.Version == "" {
			ve.Add(fmt.Sprintf("runners[%d].runner", i), domain.IssueCodeRequired, "runner 与 version 必填")
		}
		if r.Execution.Profile == "" {
			ve.Add(fmt.Sprintf("runners[%d].execution.profile", i), domain.IssueCodeRequired, "execution.profile 必填")
		}
	}
	if !ve.Empty() {
		return nil, ve
	}

	// 默认行名派生的占用集合（D-78）= 用户显式名 + 注入行保留名：
	// 派生只发生在这之后，天然不会与任何显式名 / 保留名 / 先派生的名字撞车。
	for name := range reservedNames {
		usedNames[name] = true
	}

	// ---- 3. 注入判定（C-5.2：deploy XOR service 决定 service-deploy / service-clean）----
	precheck, perr := a.resolvePrecheck(ctx, m.Task.Precheck, ve)
	if perr != nil {
		return nil, perr
	}
	if !ve.Empty() {
		return nil, ve
	}

	// ---- 5/6/9/12. 逐 runner 校验与冻结 ----
	users := make([]resolvedUser, 0, len(m.Task.Runners))
	for i := range m.Task.Runners {
		in := &m.Task.Runners[i]
		if in.Runner == "" || in.Version == "" || in.Execution.Profile == "" {
			continue // 已由上面的 issue 覆盖
		}
		spec, err := a.Catalog.Resolve(ctx, in.Runner, in.Version)
		if err != nil {
			return nil, domain.NewFailureError(domain.CodeRunnerNotFound,
				fmt.Sprintf("runners[%d].runner %q@%q 不在注册表中", i, in.Runner, in.Version),
				map[string]any{"path": fmt.Sprintf("runners[%d].runner", i), "runner": in.Runner, "version": in.Version})
		}
		if spec.Role == domain.RoleDeploy || spec.Role == domain.RoleClean {
			return nil, domain.NewFailureError(domain.CodeRunnerNotFound,
				fmt.Sprintf("runners[%d].runner %q 的角色 %s 由平台自动注入，不可手动引用", i, in.Runner, spec.Role),
				map[string]any{"path": fmt.Sprintf("runners[%d].runner", i)})
		}
		// Profile（C-5.1 第 6 条）。
		if a.ProfileExists != nil {
			ok, perr := a.ProfileExists(ctx, in.Execution.Profile)
			if perr != nil {
				return nil, perr
			}
			if !ok {
				return nil, domain.NewFailureError(domain.CodeExecutionProfileMissing,
					fmt.Sprintf("runners[%d].execution.profile %q 未登记", i, in.Execution.Profile),
					map[string]any{"path": fmt.Sprintf("runners[%d].execution.profile", i), "profile": in.Execution.Profile})
			}
		}
		// 超时（C-5.1 第 12 条；0021 起 CHECK 上限 2592000）。
		timeout := in.TimeoutSeconds
		if timeout <= 0 {
			timeout = a.DefaultTimeoutSeconds
		}
		if timeout > a.MaxTimeoutSeconds {
			ve.Add(fmt.Sprintf("runners[%d].timeout_seconds", i), domain.IssueCodeTimeoutRange,
				"timeout_seconds 超过上限 %d 秒（§6.6）", a.MaxTimeoutSeconds)
		}
		// on_failure 合并取严（C-5.1 第 9 条）：不得弱化 Runner 声明。
		onFailure := firstNonEmpty(spec.OnFailure, domain.OnFailureContinue)
		if in.OnFailure != "" {
			if weaker(in.OnFailure, onFailure) {
				ve.Add(fmt.Sprintf("runners[%d].on_failure", i), domain.IssueCodeOnFailure,
					"on_failure=%s 会弱化 Runner 声明 %s（§7.3）", in.OnFailure, onFailure)
			} else {
				onFailure = in.OnFailure
			}
		}
		if spec.Role == domain.RolePreCheck && onFailure != domain.OnFailureAbortTask {
			ve.Add(fmt.Sprintf("runners[%d].on_failure", i), domain.IssueCodeOnFailure,
				"pre_check 角色必须 on_failure=abort_task（§7.3）")
		}
		// 行名（D-78）：未命名 runner 按注册表 Runner 名派生默认；派生名也进 usedNames，
		// 后续同名引用会自动让位到下一个序号。
		rowName := in.Name
		if rowName == "" {
			rowName = defaultRunnerRowName(spec.Name, usedNames)
			usedNames[rowName] = true
		}
		mergedResources := spec.Resources
		if in.Resources != nil {
			var rissues []domain.ValidationIssue
			mergedResources, rissues = mergeRunnerResources(spec.Resources, *in.Resources)
			for _, is := range rissues {
				is.Path = fmt.Sprintf("runners[%d].%s", i, is.Path)
				ve.Issues = append(ve.Issues, is)
			}
		}
		users = append(users, resolvedUser{spec: spec, in: in, rowName: rowName, resources: mergedResources})
	}
	if !ve.Empty() {
		return nil, ve
	}

	// ---- 7. 输入校验（D-67：jsonl 带行号 + 字段名）----
	for _, u := range users {
		validateInputAt(ve, u.spec, u.in.Input,
			fmt.Sprintf("runners[%d].input", indexRunners(m, u.in)))
		// runner 级 env 校验（issue #246）：键名合法 + 不用平台保留前缀（AG_* 会被
		// 平台强制注入覆写，静默 shadowing 太坑，提交期直接拒）。
		idx := indexRunners(m, u.in)
		for key, val := range u.in.Env {
			path := fmt.Sprintf("runners[%d].env.%s", idx, key)
			if !validEnvName(key) {
				ve.Issues = append(ve.Issues, domain.ValidationIssue{
					Path: path, Code: domain.IssueCodeInvalidEnvName,
					Message: fmt.Sprintf("env 键 %q 不合法（须匹配 [A-Za-z_][A-Za-z0-9_]*，长度 ≤128）", key),
				})
				continue
			}
			if strings.HasPrefix(key, "AG_") {
				ve.Issues = append(ve.Issues, domain.ValidationIssue{
					Path: path, Code: domain.IssueCodeReservedEnvPrefix,
					Message: fmt.Sprintf("env 键 %q 以 AG_ 开头（平台保留前缀，会被平台注入覆写）", key),
				})
			}
			if len(val) > MaxRunnerEnvValueBytes {
				ve.Issues = append(ve.Issues, domain.ValidationIssue{
					Path: path, Code: domain.IssueCodeInvalidEnvName,
					Message: fmt.Sprintf("env 值 %q 超过 %d 字节上限", key, MaxRunnerEnvValueBytes),
				})
			}
		}
	}
	// 平台注入行同样按 Runner 的 input_format / parameters / input_cardinality 校验
	// （#389）：deploy.input 与显式 precheck.input 以前直到渲染阶段才进入管道，
	// 绕过了 runners[] 的校验循环，single Runner 的第二条记录在 dry_run 时仍 valid=true。
	if deploySpec != nil && m.Task.Deploy != nil {
		validateInputAt(ve, *deploySpec, m.Task.Deploy.Input, "task.deploy.input")
	}
	if precheck.fromManifest != nil && precheck.runner != nil {
		validateInputAt(ve, *precheck.runner, precheck.fromManifest.Input, "task.precheck.input")
	}
	if !ve.Empty() {
		return nil, ve
	}

	// ---- 11. precheck: auto 的唯一性（C-5.1；显式对象形态在 resolvePrecheck 已校验）----
	if precheck.inject && precheck.fromManifest == nil {
		precheckers, err := a.Catalog.List(ctx, domain.RolePreCheck, false)
		if err != nil {
			return nil, err
		}
		if len(precheckers) != 1 {
			return nil, domain.NewFailureError(domain.CodeValidationError,
				fmt.Sprintf("precheck: auto 需要注册表恰好一个 role=pre_check 的 Runner，实际 %d 个", len(precheckers)),
				map[string]any{"issues": []any{map[string]any{
					"path": "task.precheck", "code": domain.IssueCodePrecheckCount, "message": "pre_check Runner 必须唯一",
				}}})
		}
		precheck.runner = &precheckers[0]
		precheck.profile = firstUserProfile(m)
	}

	// ---- 8/10. exports/consumes 闭合 + required env（§5.12 / §12.4）----
	provided := map[string]string{} // key -> 来源描述
	if m.Task.Service != nil {
		provided[EnvServedURL] = "service"
		if m.Task.Service.ModelName != "" {
			provided[EnvServedModelName] = "service"
		}
		if m.Task.Service.ModelPath != "" {
			provided[EnvModelPath] = "service"
		}
	}
	for k := range m.Task.Env {
		provided[k] = "env"
	}
	for k := range m.Task.Secrets {
		provided[k] = "secret"
	}
	// 部署模式：service-deploy 的四件套（AG_SERVED_* / AG_MODEL_PATH / AG_DEPLOY_REF）
	// 是内置契约的下游来源（§5.12）；consumes 对它们闭合合法。
	if m.Task.Deploy != nil {
		provided[EnvServedURL] = "deploy"
		provided[EnvServedModelName] = "deploy"
		provided[EnvModelPath] = "deploy"
		provided[EnvDeployRef] = "deploy"
	}
	// exports 不允许重复 key（§5.12）。
	seenExports := map[string]int{}
	for i := range m.Task.Runners {
		for _, key := range users[i].spec.Exports {
			if prev, dup := seenExports[key]; dup {
				ve.Add(fmt.Sprintf("runners[%d].exports", i), domain.IssueCodeExportDupKey,
					"exports key %q 与 runners[%d] 重复（§5.12 组合期禁止重复 key）", key, prev)
				continue
			}
			seenExports[key] = i
		}
	}
	if !ve.Empty() {
		return nil, ve
	}
	// 平台默认绑定的凭据（env 名 → "<secret_name>/<key>"）：Task 没给、按同名已登记凭据引用绑定。
	defaultSecrets := map[string]string{}
	// checkRequiredEnv 校验一个 runner 的必填 env 是否都有来源。必填的 **secret** 变量在 Task
	// 没给时先尝试平台默认绑定（defaultSecret）。secretsOnly 用于平台注入的行：它们的非敏感
	// 必填变量（如 AG_GENET_BASE_URL）可以来自 runner.yaml 缺省值或平台配置，提交期不在这里查。
	checkRequiredEnv := func(path string, env map[string]domain.EnvVar, secretsOnly bool) error {
		for envKey, decl := range env {
			if !decl.Required || (secretsOnly && !decl.Secret) {
				continue
			}
			if _, ok := provided[envKey]; ok || isPublicParamEnv(envKey) {
				continue
			}
			if decl.Secret {
				ref, issue, err := a.defaultSecret(ctx, envKey)
				if err != nil {
					return err
				}
				if issue != "" {
					ve.Add(path, domain.IssueCodeSecretRequired, "%s", issue)
					continue
				}
				if ref != "" {
					defaultSecrets[envKey] = ref
					provided[envKey] = "secret"
					continue
				}
				ve.Add(path, domain.IssueCodeSecretRequired,
					"Runner 必填的凭据 %s 没有来源：task.secrets 未提供，平台也没有登记同名凭据引用——请在 task.secrets 提供，或由管理员登记 name=%s 的凭据引用（POST /admin/secrets，需位于 Runner 命名空间）后由平台自动绑定",
					envKey, envKey)
				continue
			}
			ve.Add(path, domain.IssueCodeEnvMissing,
				"Runner 声明的必填环境变量 %s 没有来源（Task env / secrets / 上游 exports）", envKey)
		}
		return nil
	}

	// 平台注入的行（deploy / 它配对的 clean / precheck）的必填凭据同样要有来源。以前这里不查：
	// 缺 GENET_API_KEY 要等 deploy runner 跑起来读不到才退出 2，提交时就能说清楚并自动绑定。
	if deploySpec != nil {
		if err := checkRequiredEnv("task.deploy", deploySpec.Env, true); err != nil {
			return nil, err
		}
		if deploySpec.CleanRunner != "" {
			// 解析失败留给 buildPipeline 报 RUNNER_INVALID（那里的错误信息更完整）。
			if cleanSpec, cerr := a.Catalog.Resolve(ctx, deploySpec.CleanRunner, ""); cerr == nil {
				if err := checkRequiredEnv("task.deploy", cleanSpec.Env, true); err != nil {
					return nil, err
				}
			}
		}
	}
	if precheck.runner != nil {
		if err := checkRequiredEnv("task.precheck", precheck.runner.Env, true); err != nil {
			return nil, err
		}
	}

	// consumes 按管道序闭合：前序 runner 的 exports 对后续 runner 可见（§5.12）。
	for i := range m.Task.Runners {
		u := users[i]
		for _, key := range u.spec.Consumes {
			if _, ok := provided[key]; !ok {
				ve.Add(fmt.Sprintf("runners[%d].consumes", i), domain.IssueCodeConsumeOpen,
					"consumes key %q 没有上游导出、静态 service 值或 Task 级来源（§5.12）", key)
			}
		}
		if err := checkRequiredEnv(fmt.Sprintf("runners[%d].env", i), u.spec.Env, false); err != nil {
			return nil, err
		}
		// 本 runner 的 exports 进入下游可见集合（管道序即依赖方向）。
		for _, key := range u.spec.Exports {
			if _, exists := provided[key]; !exists {
				provided[key] = fmt.Sprintf("runners[%d]", i)
			}
		}
	}
	for name := range m.Task.Secrets {
		if a.SecretExists != nil {
			ok, serr := a.SecretExists(ctx, name)
			if serr != nil {
				return nil, serr
			}
			if !ok {
				ve.Add("task.secrets", domain.IssueCodeSecretMissing, "secret 引用 %q 不存在", name)
			}
		}
	}
	if !ve.Empty() {
		return nil, ve
	}

	// ---- 组装管道 ----
	return a.buildPipeline(ctx, m, users, precheck, deploySpec, taskID, actor, actorEmail, now, defaultSecrets)
}
