package orchestrator

// 装配期的解析与校验：输入文件、资源覆盖、默认凭据、行名与预检决策。
import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"k8s.io/apimachinery/pkg/api/resource"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// validateInputAt 按 Runner 声明的 input_format / parameters / input_cardinality 校验输入原文，
// 并把每条 issue 的 path 改写到提交体中的字段位置（runners[i].input / task.deploy.input /
// task.precheck.input）。行号与字段名保持 domain 校验器的原值。
func validateInputAt(ve *domain.ValidationError, spec domain.RunnerSpec, raw, path string) {
	for _, is := range domain.ValidateInputCardinality(spec.InputFormat, raw, spec.Parameters, spec.InputCardinality) {
		is.Path = path
		ve.Issues = append(ve.Issues, is)
	}
}

// mergeRunnerResources 合并 Manifest 的行级资源覆盖（issue #285）：只允许提高
// runner.yaml 的默认 cpu / memory / shm（按 K8s quantity 比较），不允许降低；
// GPU 覆盖当前不开放（涉及调度与独占语义）；shm 不得超过合并后的 memory。
// runner.yaml 未声明 shm 时，K8s 容器 /dev/shm 的有效默认是 64Mi（平台不渲染
// emptyDir 时由运行时默认提供），因此 64Mi 是隐式下界，不能借“只升不降”把它调小。
// 返回的 issue path 相对 resources（调用方补 runners[i]. 前缀）。
func mergeRunnerResources(base, override domain.ResourceRequest) (domain.ResourceRequest, []domain.ValidationIssue) {
	const defaultShmQuantity = "64Mi"
	merged := base
	var issues []domain.ValidationIssue
	compareAndSet := func(field, baseRaw, floorRaw, overRaw string) string {
		baseRaw = strings.TrimSpace(baseRaw)
		overRaw = strings.TrimSpace(overRaw)
		if overRaw == "" {
			return baseRaw
		}
		q, err := resource.ParseQuantity(overRaw)
		if err != nil {
			issues = append(issues, domain.ValidationIssue{
				Path: "resources." + field, Code: domain.IssueCodeInputSyntax,
				Message: fmt.Sprintf("resources.%s %q 不是合法的 K8s quantity", field, overRaw),
			})
			return baseRaw
		}
		if q.Sign() <= 0 {
			issues = append(issues, domain.ValidationIssue{
				Path: "resources." + field, Code: domain.IssueCodeInputSyntax,
				Message: fmt.Sprintf("resources.%s=%s 必须大于 0", field, overRaw),
			})
			return baseRaw
		}
		floorRaw = strings.TrimSpace(floorRaw)
		if floorRaw != "" {
			fq, ferr := resource.ParseQuantity(floorRaw)
			if ferr == nil && q.Cmp(fq) < 0 {
				msg := fmt.Sprintf("resources.%s=%s 不能低于 Runner 默认值 %s（只允许提高）", field, overRaw, floorRaw)
				if field == "shm" && baseRaw == "" {
					msg = fmt.Sprintf("resources.shm=%s 不能低于未声明 shm 时的有效默认值 %s（K8s /dev/shm 默认；只允许提高）", overRaw, floorRaw)
				}
				issues = append(issues, domain.ValidationIssue{
					Path: "resources." + field, Code: domain.IssueCodeUnsupported,
					Message: msg,
				})
				return baseRaw
			}
		}
		return overRaw
	}
	if override.GPU.Count != 0 || strings.TrimSpace(override.GPU.Resource) != "" {
		issues = append(issues, domain.ValidationIssue{
			Path: "resources.gpu", Code: domain.IssueCodeUnsupported,
			Message: "当前不支持在 Manifest 覆盖 GPU 资源（GPU 计数涉及调度与独占语义，请使用 Runner 默认值）",
		})
	}
	cpuFloor := strings.TrimSpace(base.CPU)
	memoryFloor := strings.TrimSpace(base.Memory)
	shmFloor := strings.TrimSpace(base.Shm)
	if shmFloor == "" {
		shmFloor = defaultShmQuantity
	}
	merged.CPU = compareAndSet("cpu", base.CPU, cpuFloor, override.CPU)
	merged.Memory = compareAndSet("memory", base.Memory, memoryFloor, override.Memory)
	merged.Shm = compareAndSet("shm", base.Shm, shmFloor, override.Shm)
	if merged.Shm != "" && merged.Memory != "" {
		sq, serr := resource.ParseQuantity(merged.Shm)
		mq, merr := resource.ParseQuantity(merged.Memory)
		if serr == nil && merr == nil && sq.Cmp(mq) > 0 {
			issues = append(issues, domain.ValidationIssue{
				Path: "resources.shm", Code: domain.IssueCodeUnsupported,
				Message: fmt.Sprintf("resources.shm=%s 不能超过 memory=%s", merged.Shm, merged.Memory),
			})
		}
	}
	return merged, issues
}

// defaultSecret 是平台默认绑定：按环境变量名查已登记的凭据引用（secret_refs.name == 环境变量名，
// 与 task.secrets 的键同名约定一致），命中且位于 Runner 命名空间时返回执行层可渲染的
// "<secret_name>/<key>"。平台只搬运位置、不碰值（C-10）。
//
// 登记项在别的命名空间时不绑定，返回一段说明（issue）：Secret 只能同命名空间引用，
// 硬绑会让 Job 卡在 CreateContainerConfigError。没有登记项时都返回空（调用方报"没有来源"）。
func (a *Assembler) defaultSecret(ctx context.Context, envKey string) (ref, issue string, err error) {
	if a.SecretRefLookup == nil {
		return "", "", nil
	}
	loc, ok, err := a.SecretRefLookup(ctx, envKey)
	if err != nil || !ok {
		return "", "", err
	}
	if a.RunnerNamespace != "" && loc.Namespace != a.RunnerNamespace {
		return "", fmt.Sprintf(
			"Runner 必填的凭据 %s 没有来源：平台登记的同名凭据引用位于命名空间 %s，而 Runner 运行在 %s（Secret 只能同命名空间引用）；请在 %s 登记该凭据，或在 task.secrets 里显式提供",
			envKey, loc.Namespace, a.RunnerNamespace, a.RunnerNamespace), nil
	}
	return loc.SecretName + "/" + loc.Key, "", nil
}

// defaultRunnerRowName 派生未命名 runner 的执行行名（D-78）：基名 = 解析出的注册表
// Runner 名（namePattern 限 [a-z0-9-] ≤63，追加序号后仍远小于 D-58 的 200 rune，无需截断）；
// 与用户名 / 注入行名 / 已派生名冲突时从 -2 起追加序号，直到唯一。
func defaultRunnerRowName(base string, used map[string]bool) string {
	if !used[base] {
		return base
	}
	for n := 2; ; n++ {
		candidate := fmt.Sprintf("%s-%d", base, n)
		if !used[candidate] {
			return candidate
		}
	}
}

// indexRunners 找 in 在 runners[] 里的下标（issue 定位用）。
func indexRunners(m *Manifest, in *RunnerInput) int {
	for i := range m.Task.Runners {
		if &m.Task.Runners[i] == in {
			return i
		}
	}
	return 0
}

// weaker 报告 manifest 的 on_failure 是否比 Runner 声明更弱（只能取严，§7.3）。
func weaker(in, declared string) bool {
	return declared == domain.OnFailureAbortTask && in == domain.OnFailureContinue
}

func firstUserProfile(m *Manifest) string {
	for i := range m.Task.Runners {
		if m.Task.Runners[i].Execution.Profile != "" {
			return m.Task.Runners[i].Execution.Profile
		}
	}
	return ""
}

// precheckDecision 是 precheck 的注入判定结果。
type precheckDecision struct {
	inject       bool
	off          bool
	fromManifest *PrecheckSpec
	runner       *domain.RunnerSpec
	profile      string
}

// resolvePrecheck 解析 precheck 字段：缺省 auto / "auto" / "off" / 显式对象（C-5.2）。
func (a *Assembler) resolvePrecheck(ctx context.Context, raw json.RawMessage, ve *domain.ValidationError) (precheckDecision, error) {
	dec := precheckDecision{inject: true} // 缺省 auto
	if len(raw) == 0 {
		return dec, nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		switch s {
		case "", "auto":
			return dec, nil
		case "off":
			dec.inject = false
			dec.off = true
			return dec, nil
		default:
			ve.Add("task.precheck", domain.IssueCodeUnsupported, "precheck 只接受 auto | off | 显式对象")
			return dec, error(ve)
		}
	}
	var spec PrecheckSpec
	if err := json.Unmarshal(raw, &spec); err != nil {
		ve.Add("task.precheck", domain.IssueCodeUnsupported, "precheck 形态不合法（auto | off | 显式对象）")
		return dec, error(ve)
	}
	if spec.Runner == "" || spec.Version == "" || spec.Execution.Profile == "" {
		ve.Add("task.precheck", domain.IssueCodeRequired, "precheck 显式对象必须给 runner / version / execution.profile")
		return dec, error(ve)
	}
	rspec, err := a.Catalog.Resolve(ctx, spec.Runner, spec.Version)
	if err != nil {
		return dec, domain.NewFailureError(domain.CodeRunnerNotFound,
			fmt.Sprintf("task.precheck.runner %q@%q 不在注册表中", spec.Runner, spec.Version),
			map[string]any{"path": "task.precheck.runner"})
	}
	if rspec.Role != domain.RolePreCheck {
		ve.Add("task.precheck", domain.IssueCodeUnsupported, "precheck 显式对象必须引用 role=pre_check 的 Runner")
		return dec, error(ve)
	}
	dec.fromManifest = &spec
	dec.runner = &rspec
	dec.profile = spec.Execution.Profile
	return dec, nil
}
