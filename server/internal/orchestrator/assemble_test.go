package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/executor"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

// fakeCatalog 是 Assemble 的假注册表（不落库）。
type fakeCatalog struct {
	specs  map[string]domain.RunnerSpec
	listed map[string][]domain.RunnerSpec
}

func (f *fakeCatalog) Resolve(_ context.Context, name, version string) (domain.RunnerSpec, error) {
	if version == "" {
		// 最高版本（这里简化为 map 里该 name 的任意一条）。
		for k, v := range f.specs {
			if strings.HasPrefix(k, name+"@") {
				return v, nil
			}
		}
		return domain.RunnerSpec{}, domain.NewFailureError(domain.CodeRunnerNotFound, "runner not found: "+name, nil)
	}
	if v, ok := f.specs[name+"@"+version]; ok {
		return v, nil
	}
	return domain.RunnerSpec{}, domain.NewFailureError(domain.CodeRunnerNotFound, "runner not found: "+name+"@"+version, nil)
}

func (f *fakeCatalog) List(_ context.Context, role string, _ bool) ([]domain.RunnerSpec, error) {
	return f.listed[role], nil
}

func testSpec(name, version, role string) domain.RunnerSpec {
	return domain.RunnerSpec{
		Name: name, Version: version, Role: role,
		OnFailure:   domain.OnFailureContinue,
		Entry:       []string{"/runner/run.sh"},
		InputFormat: domain.InputFormatJSONL,
		Image:       "registry/argus/" + name + ":" + version,
	}
}

// 内置 deploy/clean runner 的注册名（与 runners/*/runner.yaml 一致；平台不按
// provider 路由——deploy 行按提交体引用注入、clean 行按 CleanRunner 声明注入）。
const (
	builtinDeployName = "genet-deploy"
	builtinCleanName  = "genet-clean"
	// existingDeployName 不声明 clean_runner → 无 clean 阶段（解耦裁决的对照样）。
	existingDeployName = "existing-deploy"
)

func builtin(name string) domain.RunnerSpec {
	s := testSpec(name, "1.0.0", "test")
	switch name {
	case builtinDeployName:
		s.Role = domain.RoleDeploy
		s.InputFormat = domain.InputFormatYAML
		s.CleanRunner = builtinCleanName
	case existingDeployName:
		s.Role = domain.RoleDeploy
		s.InputFormat = domain.InputFormatJSONL
		// 不声明 CleanRunner：无可拆除对象，clean 不注入。
	case builtinCleanName:
		s.Role = domain.RoleClean
	}
	return s
}

func testAssembler(c Catalog) *Assembler {
	return &Assembler{
		Catalog: c,
		ProfileExists: func(_ context.Context, name string) (bool, error) {
			return name != "missing", nil
		},
		SecretExists: func(_ context.Context, name string) (bool, error) {
			return name != "missing/secret", nil
		},
		DefaultTimeoutSeconds: 3600,
		MaxTimeoutSeconds:     86400,
		MaxRunners:            200,
	}
}

func baseManifest() *Manifest {
	return &Manifest{Task: TaskBody{
		Name:    "demo",
		Service: &ServiceManifest{URL: "http://10.0.0.10:8000/v1", ModelName: "Qwen3-32B"},
		Runners: []RunnerInput{
			{Name: "acc", Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"},
				Input: `{"dataset":"/data/a"}`},
		},
	}}
}

func catalogWithBuiltin() *fakeCatalog {
	c := &fakeCatalog{specs: map[string]domain.RunnerSpec{}, listed: map[string][]domain.RunnerSpec{}}
	c.specs[builtinDeployName+"@1.0.0"] = builtin(builtinDeployName)
	c.specs[builtinCleanName+"@1.0.0"] = builtin(builtinCleanName)
	c.specs[existingDeployName+"@1.0.0"] = builtin(existingDeployName)
	c.specs["aisbench-acc@1.0.0"] = testSpec("aisbench-acc", "1.0.0", "test")
	// precheck: auto 要求注册表恰好一个 role=pre_check（C-5.1 第 11 条）。
	pc := testSpec("endpoint-probe", "1.0.0", domain.RolePreCheck)
	pc.OnFailure = domain.OnFailureAbortTask
	c.specs["endpoint-probe@1.0.0"] = pc
	c.listed[domain.RolePreCheck] = []domain.RunnerSpec{pc}
	return c
}

func TestAssembleExternalModeInjectsNoDeploy(t *testing.T) {
	c := catalogWithBuiltin()
	p, err := testAssembler(c).Assemble(context.Background(), baseManifest(), "t-20261110-AAAA", "dev", "", nil)
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	for _, rr := range p.Runners {
		if rr.Role == domain.RoleDeploy || rr.Role == domain.RoleClean {
			t.Fatalf("外接模式不应注入 %s", rr.Role)
		}
	}
	if p.Endpoint == nil || p.Endpoint.Key != "http://10.0.0.10:8000" {
		t.Fatalf("endpoint_key 规范化错误: %+v", p.Endpoint)
	}
	for _, rr := range p.Runners {
		if rr.EndpointKey == nil || *rr.EndpointKey != "http://10.0.0.10:8000" {
			t.Fatalf("runner %s 的 endpoint_key 未回填", rr.Name)
		}
	}
}

func TestAssembleDeployModeInjectsDeployAndClean(t *testing.T) {
	c := catalogWithBuiltin()
	m := &Manifest{Task: TaskBody{
		Name:   "deployed",
		Deploy: &DeployManifest{Runner: builtinDeployName, Version: "1.0.0", Input: "model: Qwen3-32B\n"},
		Runners: []RunnerInput{
			{Name: "acc", Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
		},
	}}
	p, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-BBBB", "dev", "", nil)
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	if p.Runners[0].Name != builtinDeployName || p.Runners[0].Role != domain.RoleDeploy {
		t.Fatalf("seq=1 应为 deploy 引用行: %+v", p.Runners[0])
	}
	last := p.Runners[len(p.Runners)-1]
	if last.Name != builtinCleanName || last.Role != domain.RoleClean {
		t.Fatalf("最后一行应为 clean 注入行（按 clean_runner 声明）: %+v", last)
	}
	if p.DeployDoc == nil || p.DeployDoc.ReleaseName == "" {
		t.Fatalf("部署模式应冻结 DeployDoc: %+v", p.DeployDoc)
	}
	if p.DeployDoc.Runner != builtinDeployName || p.DeployDoc.Input != "model: Qwen3-32B\n" {
		t.Fatalf("DeployDoc 应冻结 runner 引用: %+v", p.DeployDoc)
	}
	for i, rr := range p.Runners {
		if rr.Seq != i+1 {
			t.Fatalf("seq 不连续: runners[%d].seq=%d", i, rr.Seq)
		}
		if rr.EndpointKey != nil {
			t.Fatalf("部署模式不应有 endpoint_key: %s", rr.Name)
		}
	}
}

// TestAssembleDeployWithoutCleanDeclaration 是解耦裁决的对照样：deploy runner 未声明
// clean_runner（如 existing-deploy）→ 只注入 deploy 行，不注入 clean。
func TestAssembleDeployWithoutCleanDeclaration(t *testing.T) {
	c := catalogWithBuiltin()
	m := &Manifest{Task: TaskBody{
		Name: "existing",
		Deploy: &DeployManifest{Runner: existingDeployName, Version: "1.0.0",
			Input: `{"url":"http://10.0.0.10:8000/v1","model_name":"Qwen3-32B"}`},
		Runners: []RunnerInput{
			{Name: "acc", Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
		},
	}}
	p, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-HHHH", "dev", "", nil)
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	if p.Runners[0].Name != existingDeployName || p.Runners[0].Role != domain.RoleDeploy {
		t.Fatalf("seq=1 应为 existing-deploy: %+v", p.Runners[0])
	}
	for _, rr := range p.Runners {
		if rr.Role == domain.RoleClean {
			t.Fatalf("未声明 clean_runner 不应注入 clean 行: %+v", p.Runners)
		}
	}
}

// TestAssembleDeployRunnerRoleEnforced：deploy.runner 必须引用 role=deploy 的 Runner。
func TestAssembleDeployRunnerRoleEnforced(t *testing.T) {
	c := catalogWithBuiltin()
	m := &Manifest{Task: TaskBody{
		Name:   "bad-role",
		Deploy: &DeployManifest{Runner: "aisbench-acc", Version: "1.0.0"},
		Runners: []RunnerInput{
			{Name: "acc", Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
		},
	}}
	_, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-IIII", "dev", "", nil)
	var fe *domain.FailureError
	if !errAs(err, &fe) || fe.Failure.Code != domain.CodeValidationError {
		t.Fatalf("非 deploy 角色应拒绝（VALIDATION_ERROR）: %v", err)
	}
}

func TestAssemblePrecheckAutoInjectsFirst(t *testing.T) {
	c := catalogWithBuiltin()
	pc := testSpec("endpoint-probe", "1.0.0", domain.RolePreCheck)
	pc.OnFailure = domain.OnFailureAbortTask
	c.listed[domain.RolePreCheck] = []domain.RunnerSpec{pc}
	c.specs["endpoint-probe@1.0.0"] = pc

	p, err := testAssembler(c).Assemble(context.Background(), baseManifest(), "t-20261110-CCCC", "dev", "", nil)
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	if len(p.Runners) != 2 || p.Runners[0].Name != InjectedPrecheckName {
		t.Fatalf("precheck 应注入为第一行: %+v", p.Runners)
	}
	if p.Runners[0].OnFailure != domain.OnFailureAbortTask {
		t.Fatalf("pre_check 必须 abort_task: %s", p.Runners[0].OnFailure)
	}
	if !p.Resolved.Precheck.Injected || p.Resolved.Precheck.Runner != "endpoint-probe" {
		t.Fatalf("resolved.precheck 错误: %+v", p.Resolved.Precheck)
	}
}

func TestAssemblePrecheckOffSkipsInjection(t *testing.T) {
	c := catalogWithBuiltin()
	m := baseManifest()
	m.Task.Precheck = json.RawMessage(`"off"`)
	p, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-DDDD", "dev", "", nil)
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	if p.Resolved.Precheck.Injected {
		t.Fatalf("precheck=off 不应注入")
	}
}

// D-77：runners 可为 0——「只验证服务能否启动」（deploy + precheck + clean）是合法 Task。
func TestAssembleNoTestRunnersAllowed(t *testing.T) {
	c := catalogWithBuiltin()
	m := &Manifest{Task: TaskBody{
		Name:   "deploy-only",
		Deploy: &DeployManifest{Runner: builtinDeployName, Version: "1.0.0", Input: "model: Qwen3-32B\n"},
	}}
	p, err := testAssembler(c).Assemble(context.Background(), m, "t-20261111-CCCC", "dev", "", nil)
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	if len(p.Runners) < 2 {
		t.Fatalf("deploy + precheck(+clean) 至少两行: %+v", p.Runners)
	}
	if p.Runners[0].Role != domain.RoleDeploy {
		t.Fatalf("seq=1 应为 deploy 注入行: %+v", p.Runners[0])
	}
	for _, rr := range p.Runners[1:] {
		if rr.Role != domain.RolePreCheck && rr.Role != domain.RoleClean {
			t.Fatalf("0 个用户 runner 时只应出现注入行: %+v", rr)
		}
	}
}

// D-78：task.name 与 runners[].name 均可选——缺省名由平台生成：
// task.name 缺省取 Task ID；未命名 runner 的行名按注册表 Runner 名派生（重名追加序号）。
func TestAssembleDefaultsGeneratedNames(t *testing.T) {
	c := catalogWithBuiltin()
	m := &Manifest{Task: TaskBody{
		Service:  &ServiceManifest{URL: "http://10.0.0.10:8000/v1"},
		Precheck: json.RawMessage(`"off"`),
		Runners: []RunnerInput{
			{Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
			{Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
			{Name: "acc", Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
		},
	}}
	p, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-JJJJ", "dev", "", nil)
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	if p.Task.Name != "t-20261110-JJJJ" {
		t.Fatalf("task.name 缺省应为 Task ID: %q", p.Task.Name)
	}
	want := []string{"aisbench-acc", "aisbench-acc-2", "acc"}
	for i, name := range want {
		if p.Runners[i].Name != name {
			t.Fatalf("runners[%d].name = %q, want %q", i, p.Runners[i].Name, name)
		}
	}
	// 输入落档清单的行名与执行行一致。
	if p.Inputs[0].Name != "aisbench-acc" {
		t.Fatalf("input 行名应跟随执行行名: %+v", p.Inputs[0])
	}
}

// D-78 对照样：派生名与显式名撞车时，派生方让位到下一个序号（显式名永远不被改写）。
func TestAssembleDerivedNameYieldsToExplicitName(t *testing.T) {
	c := catalogWithBuiltin()
	m := &Manifest{Task: TaskBody{
		Service:  &ServiceManifest{URL: "http://10.0.0.10:8000/v1"},
		Precheck: json.RawMessage(`"off"`),
		Runners: []RunnerInput{
			{Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
			{Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
			{Name: "aisbench-acc-2", Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
		},
	}}
	p, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-KKKK", "dev", "", nil)
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	want := []string{"aisbench-acc", "aisbench-acc-3", "aisbench-acc-2"}
	for i, name := range want {
		if p.Runners[i].Name != name {
			t.Fatalf("runners[%d].name = %q, want %q（派生名不得占用显式名）", i, p.Runners[i].Name, name)
		}
	}
}

// D-78 对照样：显式名的唯一性 / 保留名约束不变；未命名 runner 不再报 REQUIRED。
func TestAssembleUnnamedRunnersStillValidate(t *testing.T) {
	c := catalogWithBuiltin()
	m := &Manifest{Task: TaskBody{
		Service: &ServiceManifest{URL: "http://10.0.0.10:8000/v1"},
		Runners: []RunnerInput{
			{Name: "acc", Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
			{Name: "acc", Runner: "aisbench-acc", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
		},
	}}
	_, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-LLLL", "dev", "", nil)
	var ve *domain.ValidationError
	if !errAs(err, &ve) {
		t.Fatalf("显式重名仍应拒绝: %v", err)
	}
	dup := false
	for _, is := range ve.Issues {
		if is.Code == domain.IssueCodeNameConflict && is.Path == "runners[1].name" {
			dup = true
		}
		if is.Code == domain.IssueCodeRequired && strings.HasPrefix(is.Path, "runners[") && strings.HasSuffix(is.Path, ".name") {
			t.Fatalf("name 不应再有 REQUIRED issue: %+v", is)
		}
	}
	if !dup {
		t.Fatalf("缺少 name 重复 issue: %+v", ve.Issues)
	}
}

func TestAssembleValidationErrors(t *testing.T) {
	cases := []struct {
		name string
		mut  func(*Manifest)
		code string // issue code
		path string
	}{
		{"deploy_xor_service_both", func(m *Manifest) {
			m.Task.Deploy = &DeployManifest{Runner: builtinDeployName, Version: "1.0.0"}
		}, domain.IssueCodeDeployService, "task"},
		{"deploy_xor_service_neither", func(m *Manifest) {
			m.Task.Service = nil
		}, domain.IssueCodeDeployService, "task"},
		{"injected_name_conflict", func(m *Manifest) {
			m.Task.Runners[0].Name = InjectedPrecheckName
		}, domain.IssueCodeNameConflict, "runners[0].name"},
		{"deploy_runner_name_conflict", func(m *Manifest) {
			m.Task.Service = nil
			m.Task.Deploy = &DeployManifest{Runner: builtinDeployName, Version: "1.0.0"}
			m.Task.Runners[0].Name = builtinDeployName
		}, domain.IssueCodeNameConflict, "runners[0].name"},
		{"clean_runner_name_conflict", func(m *Manifest) {
			m.Task.Service = nil
			m.Task.Deploy = &DeployManifest{Runner: builtinDeployName, Version: "1.0.0"}
			m.Task.Runners[0].Name = builtinCleanName
		}, domain.IssueCodeNameConflict, "runners[0].name"},
		{"profile_missing", func(m *Manifest) {
			m.Task.Runners[0].Execution.Profile = "missing"
		}, "EXECUTION_PROFILE_NOT_FOUND", ""},
		{"on_failure_weakened", func(m *Manifest) {
			m.Task.Runners[0].Runner = "endpoint-probe"
			m.Task.Runners[0].OnFailure = domain.OnFailureContinue
		}, domain.IssueCodeOnFailure, ""},
		{"consumes_unclosed", func(m *Manifest) {
			c := m.Task.Runners
			c[0].Runner = "consumes-runner"
		}, domain.IssueCodeConsumeOpen, ""},
		{"timeout_out_of_range", func(m *Manifest) {
			m.Task.Runners[0].TimeoutSeconds = 86401
		}, domain.IssueCodeTimeoutRange, ""},
		{"input_syntax", func(m *Manifest) {
			m.Task.Runners[0].Input = "{not json"
		}, domain.IssueCodeInputSyntax, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := catalogWithBuiltin()
			c.specs["consumes-runner@1.0.0"] = func() domain.RunnerSpec {
				s := testSpec("consumes-runner", "1.0.0", "test")
				s.Consumes = []string{"AG_DEPLOY_REF"} // 外接模式没有部署导出
				return s
			}()
			c.specs["endpoint-probe@1.0.0"] = testSpec("endpoint-probe", "1.0.0", domain.RolePreCheck)
			m := baseManifest()
			tc.mut(m)
			_, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-EEEE", "dev", "", nil)
			if err == nil {
				t.Fatalf("期望校验失败")
			}
			var ve *domain.ValidationError
			var fe *domain.FailureError
			switch {
			case errAs(err, &ve):
				found := false
				for _, is := range ve.Issues {
					if is.Code == tc.code && (tc.path == "" || is.Path == tc.path) {
						found = true
					}
				}
				if !found {
					t.Fatalf("issue 不匹配: want code=%s path=%s got %+v", tc.code, tc.path, ve.Issues)
				}
			case errAs(err, &fe):
				if fe.Failure.Code != tc.code {
					t.Fatalf("failure code 不匹配: want %s got %s", tc.code, fe.Failure.Code)
				}
			default:
				t.Fatalf("错误类型不符: %T %v", err, err)
			}
		})
	}
}

// issue #371：Assemble 返回的 jsonl 输入 issue code 必须与公开文档一致（TYPE_MISMATCH / REQUIRED）。
func TestAssembleJSONLInputIssueCodes(t *testing.T) {
	c := catalogWithBuiltin()
	spec := testSpec("typed-runner", "1.0.0", "test")
	spec.Parameters = []domain.Param{
		{Name: "dataset", Type: "string", Required: true},
		{Name: "limit", Type: "integer", Required: true},
		{Name: "mode", Type: "string", Required: true},
	}
	c.specs["typed-runner@1.0.0"] = spec

	m := baseManifest()
	m.Task.Runners = []RunnerInput{{
		Name:      "typed",
		Runner:    "typed-runner",
		Version:   "1.0.0",
		Execution: ExecutionSpec{Profile: "k8s-npu"},
		Input:     `{"dataset":123,"limit":"ten"}`,
	}}
	_, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-GGGG", "dev", "", nil)
	var ve *domain.ValidationError
	if !errAs(err, &ve) {
		t.Fatalf("期望 ValidationError，实际 %T %v", err, err)
	}
	want := map[string]bool{
		"TYPE_MISMATCH:dataset": false,
		"TYPE_MISMATCH:limit":   false,
		"REQUIRED:mode":         false,
	}
	for _, is := range ve.Issues {
		if is.Path != "runners[0].input" {
			t.Errorf("path = %q，期望 runners[0].input", is.Path)
		}
		if is.Line != 1 {
			t.Errorf("line = %d，期望 1（%+v）", is.Line, is)
		}
		key := is.Code + ":" + is.Field
		if _, ok := want[key]; ok {
			want[key] = true
		}
	}
	for key, seen := range want {
		if !seen {
			t.Errorf("缺少 issue %s；实际 issues = %+v", key, ve.Issues)
		}
	}
	if len(ve.Issues) != len(want) {
		t.Errorf("issues 数量 = %d，期望 %d：%+v", len(ve.Issues), len(want), ve.Issues)
	}
}

// input_cardinality: single → Assemble 的输入校验必须在第二条记录所在行返回 TOO_MANY_RECORDS。
func TestAssembleJSONLInputCardinalitySingle(t *testing.T) {
	c := catalogWithBuiltin()
	spec := testSpec("single-runner", "1.0.0", "test")
	spec.InputCardinality = domain.InputCardinalitySingle
	spec.Parameters = []domain.Param{{Name: "dataset", Type: "string", Required: true}}
	c.specs["single-runner@1.0.0"] = spec

	m := baseManifest()
	m.Task.Runners = []RunnerInput{{
		Name:      "single",
		Runner:    "single-runner",
		Version:   "1.0.0",
		Execution: ExecutionSpec{Profile: "k8s-npu"},
		Input:     "{\"dataset\":\"/a\"}\n{\"dataset\":\"/b\"}\n",
	}}
	_, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-HHHH", "dev", "", nil)
	var ve *domain.ValidationError
	if !errAs(err, &ve) {
		t.Fatalf("期望 ValidationError，实际 %T %v", err, err)
	}
	if len(ve.Issues) != 1 || ve.Issues[0].Code != domain.IssueCodeTooManyRecords ||
		ve.Issues[0].Path != "runners[0].input" || ve.Issues[0].Line != 2 {
		t.Fatalf("issues = %+v, want one TOO_MANY_RECORDS at runners[0].input line 2", ve.Issues)
	}
}

// issue #389：deploy.input 也要按 deploy runner 的 input_format / input_cardinality /
// parameters 校验（以前直到 buildPipeline 才进入管道，绕过了提交校验）。
// mock-deploy 声明 clean_runner：配对 clean 同样声明 single，空输入不应被误判。
func TestAssembleDeployInputCardinalitySingle(t *testing.T) {
	c := catalogWithBuiltin()
	deploy := testSpec("mock-deploy", "1.2.11", domain.RoleDeploy)
	deploy.OnFailure = domain.OnFailureAbortTask
	deploy.InputCardinality = domain.InputCardinalitySingle
	deploy.CleanRunner = "mock-clean"
	deploy.Parameters = []domain.Param{{Name: "url", Type: "string"}}
	clean := testSpec("mock-clean", "1.0.0", domain.RoleClean)
	clean.OnFailure = domain.OnFailureAbortTask
	clean.InputCardinality = domain.InputCardinalitySingle
	c.specs["mock-deploy@1.2.11"] = deploy
	c.specs["mock-clean@1.0.0"] = clean

	newManifest := func(input string) *Manifest {
		return &Manifest{Task: TaskBody{
			Name:     "deploy-input-cardinality",
			Deploy:   &DeployManifest{Runner: "mock-deploy", Version: "1.2.11", Input: input},
			Precheck: json.RawMessage(`"off"`),
			Runners:  []RunnerInput{},
		}}
	}

	// 第二条有效记录在第 4 行（第 1 行注释、第 3 行空行不计）；clean 协同注入。
	bad := newManifest("# 注释\n{\"url\":\"http://service.invalid/v1\"}\n\n{\"url\":\"http://service.invalid/v1\"}\n")
	_, err := testAssembler(c).Assemble(context.Background(), bad, "t-20261110-DEP1", "dev", "", nil)
	var ve *domain.ValidationError
	if !errAs(err, &ve) {
		t.Fatalf("期望 ValidationError，实际 %T %v", err, err)
	}
	if len(ve.Issues) != 1 {
		t.Fatalf("issues = %+v, want one TOO_MANY_RECORDS", ve.Issues)
	}
	is := ve.Issues[0]
	if is.Code != domain.IssueCodeTooManyRecords || is.Path != "task.deploy.input" || is.Line != 4 {
		t.Fatalf("issue = %+v, want TOO_MANY_RECORDS at task.deploy.input line 4", is)
	}

	// 单条 deploy 输入（含注释与空行）合法：注入 deploy 与 clean，clean 的空输入不算多条。
	good := newManifest("# 注释\n{\"url\":\"http://service.invalid/v1\"}\n\n")
	p, err := testAssembler(c).Assemble(context.Background(), good, "t-20261110-DEP2", "dev", "", nil)
	if err != nil {
		t.Fatalf("单条 deploy 输入应通过（含 clean 注入）: %v", err)
	}
	if p.Runners[0].Name != "mock-deploy" || p.Runners[0].Role != domain.RoleDeploy {
		t.Fatalf("seq=1 应为 deploy 行: %+v", p.Runners)
	}
	last := p.Runners[len(p.Runners)-1]
	if last.Name != "mock-clean" || last.Role != domain.RoleClean {
		t.Fatalf("声明 clean_runner 应注入 clean 行: %+v", p.Runners)
	}
}

// issue #389：显式 precheck 对象的 input 与 runners[].input 同规则校验，不能绕过 cardinality。
func TestAssembleExplicitPrecheckInputCardinalitySingle(t *testing.T) {
	c := catalogWithBuiltin()
	pc := testSpec("strict-probe", "1.0.0", domain.RolePreCheck)
	pc.OnFailure = domain.OnFailureAbortTask
	pc.InputCardinality = domain.InputCardinalitySingle
	pc.Parameters = []domain.Param{{Name: "target", Type: "string"}}
	c.specs["strict-probe@1.0.0"] = pc

	m := baseManifest()
	m.Task.Precheck = json.RawMessage(`{
		"runner":"strict-probe","version":"1.0.0",
		"execution":{"profile":"k8s-npu"},
		"input":"{\"target\":\"a\"}\n{\"target\":\"b\"}\n"
	}`)
	_, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-PRE1", "dev", "", nil)
	var ve *domain.ValidationError
	if !errAs(err, &ve) {
		t.Fatalf("期望 ValidationError，实际 %T %v", err, err)
	}
	if len(ve.Issues) != 1 {
		t.Fatalf("issues = %+v, want one TOO_MANY_RECORDS", ve.Issues)
	}
	is := ve.Issues[0]
	if is.Code != domain.IssueCodeTooManyRecords || is.Path != "task.precheck.input" || is.Line != 2 {
		t.Fatalf("issue = %+v, want TOO_MANY_RECORDS at task.precheck.input line 2", is)
	}
}

// issue #285：Manifest 的 runner 行可临时提高资源（cpu/memory/shm），不可降低；
// 未给的字段沿用 runner.yaml 默认，GPU 覆盖不开放，shm 不得超过合并后的 memory。
func TestAssembleRunnerResourcesOverride(t *testing.T) {
	c := catalogWithBuiltin()
	spec := testSpec("resource-runner", "1.0.0", "test")
	spec.Resources = domain.ResourceRequest{
		CPU: "2", Memory: "4Gi", Shm: "1Gi",
		GPU: domain.GPURequest{Resource: "nvidia.com/gpu", Count: 1},
	}
	c.specs["resource-runner@1.0.0"] = spec
	newManifest := func(override *domain.ResourceRequest) *Manifest {
		m := baseManifest()
		m.Task.Precheck = json.RawMessage(`"off"`)
		m.Task.Runners = []RunnerInput{{
			Name: "acc", Runner: "resource-runner", Version: "1.0.0",
			Execution: ExecutionSpec{Profile: "k8s-npu"}, Resources: override,
		}}
		return m
	}
	t.Run("raise all supported resources and inherit untouched gpu", func(t *testing.T) {
		p, err := testAssembler(c).Assemble(context.Background(), newManifest(&domain.ResourceRequest{
			CPU: "4", Memory: "8Gi", Shm: "2Gi",
		}), "t-20261217-RES1", "dev", "", nil)
		if err != nil {
			t.Fatalf("合法提高资源应通过: %v", err)
		}
		got := p.Resolved.Runners[0].Resources
		if got.CPU != "4" || got.Memory != "8Gi" || got.Shm != "2Gi" || got.GPU.Count != 1 {
			t.Fatalf("合并后的资源不对: %+v", got)
		}
		// 从 Assemble 的冻结结果直接喂给 executor.Render：Job 实际拿到提高后的
		// requests/limits 与 /dev/shm sizeLimit（不是只在快照里好看）。
		job, rerr := executor.Render(ports.JobSpec{
			SpecVersion: ports.JobSpecVersion2, TaskID: "t-20261217-RES1", AttemptNo: 1, Seq: 1,
			RunnerName: "resource-runner", RunnerVersion: "1.0.0", Role: domain.RoleTest,
			Image: "registry.local/resource-runner:1.0.0", Command: []string{"/runner/run.sh"},
			Resources: p.Resolved.Runners[0].Resources,
			OutputDir: "/storage-root/t-20261217-RES1/attempts/1/runners/1", StoragePVC: "argus-storage",
			TimeoutSeconds: 60, Annotations: map[string]string{},
		})
		if rerr != nil {
			t.Fatalf("Render(merged resources): %v", rerr)
		}
		c := job.Spec.Template.Spec.Containers[0]
		if got := c.Resources.Limits.Cpu().String(); got != "4" {
			t.Fatalf("rendered cpu limit = %q, want 4", got)
		}
		if got := c.Resources.Limits.Memory().String(); got != "8Gi" {
			t.Fatalf("rendered memory limit = %q, want 8Gi", got)
		}
		shmFound := false
		for _, v := range job.Spec.Template.Spec.Volumes {
			if v.Name == "shm" && v.EmptyDir != nil && v.EmptyDir.SizeLimit != nil && v.EmptyDir.SizeLimit.String() == "2Gi" {
				shmFound = true
			}
		}
		if !shmFound {
			t.Fatalf("rendered /dev/shm 未拿到合并后的 2Gi 上限: %+v", job.Spec.Template.Spec.Volumes)
		}
	})

	t.Run("partial override inherits defaults", func(t *testing.T) {
		p, err := testAssembler(c).Assemble(context.Background(), newManifest(&domain.ResourceRequest{
			Memory: "8Gi",
		}), "t-20261217-RES2", "dev", "", nil)
		if err != nil {
			t.Fatalf("只提高 memory 应通过: %v", err)
		}
		got := p.Resolved.Runners[0].Resources
		if got.CPU != "2" || got.Memory != "8Gi" || got.Shm != "1Gi" || got.GPU.Count != 1 {
			t.Fatalf("部分覆盖应继承其余默认值: %+v", got)
		}
	})

	t.Run("no override keeps runner defaults", func(t *testing.T) {
		p, err := testAssembler(c).Assemble(context.Background(), newManifest(nil), "t-20261217-RES3", "dev", "", nil)
		if err != nil {
			t.Fatalf("无覆盖应通过: %v", err)
		}
		got := p.Resolved.Runners[0].Resources
		if got.CPU != "2" || got.Memory != "4Gi" || got.Shm != "1Gi" || got.GPU.Count != 1 {
			t.Fatalf("无覆盖应保留 runner 默认资源: %+v", got)
		}
	})

	badCases := []struct {
		name string
		res  domain.ResourceRequest
		path string
		code string
	}{
		{"lower memory", domain.ResourceRequest{Memory: "2Gi"}, "runners[0].resources.memory", domain.IssueCodeUnsupported},
		{"lower cpu", domain.ResourceRequest{CPU: "1"}, "runners[0].resources.cpu", domain.IssueCodeUnsupported},
		{"lower shm", domain.ResourceRequest{Shm: "512Mi"}, "runners[0].resources.shm", domain.IssueCodeUnsupported},
		{"invalid memory quantity", domain.ResourceRequest{Memory: "lots"}, "runners[0].resources.memory", domain.IssueCodeInputSyntax},
		{"shm greater than memory", domain.ResourceRequest{Memory: "8Gi", Shm: "9Gi"}, "runners[0].resources.shm", domain.IssueCodeUnsupported},
		{"gpu override not open", domain.ResourceRequest{GPU: domain.GPURequest{Count: 2}}, "runners[0].resources.gpu", domain.IssueCodeUnsupported},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			res := tc.res
			_, err := testAssembler(c).Assemble(context.Background(), newManifest(&res), "t-20261217-RES4", "dev", "", nil)
			var ve *domain.ValidationError
			if !errAs(err, &ve) {
				t.Fatalf("期望 ValidationError，实际 %T %v", err, err)
			}
			found := false
			for _, is := range ve.Issues {
				if is.Path == tc.path && is.Code == tc.code {
					found = true
				}
			}
			if !found {
				t.Fatalf("缺少 issue %s/%s；实际 %+v", tc.path, tc.code, ve.Issues)
			}
		})
	}
}

// issue #285 评审：runner.yaml 未声明 shm 时 K8s /dev/shm 有效默认是 64Mi，
// 必须作为隐式下界；零/负数量拒绝；等值不同单位按 K8s quantity 正常比较。
func TestAssembleRunnerResourcesShmImplicitDefaultAndPositive(t *testing.T) {
	c := catalogWithBuiltin()
	spec := testSpec("no-shm-runner", "1.0.0", "test")
	spec.Resources = domain.ResourceRequest{CPU: "2", Memory: "4Gi"} // 不声明 shm
	c.specs["no-shm-runner@1.0.0"] = spec
	newManifest := func(override domain.ResourceRequest) *Manifest {
		m := baseManifest()
		m.Task.Precheck = json.RawMessage(`"off"`)
		m.Task.Runners = []RunnerInput{{
			Name: "acc", Runner: "no-shm-runner", Version: "1.0.0",
			Execution: ExecutionSpec{Profile: "k8s-npu"}, Resources: &override,
		}}
		return m
	}

	t.Run("64Mi implicit default: equal allowed, lower rejected", func(t *testing.T) {
		p, err := testAssembler(c).Assemble(context.Background(), newManifest(domain.ResourceRequest{Shm: "64Mi"}),
			"t-20261217-SHM1", "dev", "", nil)
		if err != nil {
			t.Fatalf("shm=64Mi（等于隐式默认）应通过: %v", err)
		}
		if got := p.Resolved.Runners[0].Resources.Shm; got != "64Mi" {
			t.Fatalf("resolved shm = %q, want 64Mi", got)
		}
		p2, err := testAssembler(c).Assemble(context.Background(), newManifest(domain.ResourceRequest{Shm: "128Mi"}),
			"t-20261217-SHM2", "dev", "", nil)
		if err != nil {
			t.Fatalf("shm=128Mi 应通过: %v", err)
		}
		if got := p2.Resolved.Runners[0].Resources.Shm; got != "128Mi" {
			t.Fatalf("resolved shm = %q, want 128Mi", got)
		}
		_, err = testAssembler(c).Assemble(context.Background(), newManifest(domain.ResourceRequest{Shm: "1Mi"}),
			"t-20261217-SHM3", "dev", "", nil)
		var ve *domain.ValidationError
		if !errAs(err, &ve) {
			t.Fatalf("shm=1Mi 低于隐式 64Mi 应拒绝，实际 %T %v", err, err)
		}
		found := false
		for _, is := range ve.Issues {
			if is.Path == "runners[0].resources.shm" && is.Code == domain.IssueCodeUnsupported {
				found = true
			}
		}
		if !found {
			t.Fatalf("缺少 shm 下界 issue: %+v", ve.Issues)
		}
	})

	t.Run("no override keeps shm empty", func(t *testing.T) {
		p, err := testAssembler(c).Assemble(context.Background(), newManifest(domain.ResourceRequest{}),
			"t-20261217-SHM4", "dev", "", nil)
		if err != nil {
			t.Fatalf("空覆盖应通过: %v", err)
		}
		if got := p.Resolved.Runners[0].Resources.Shm; got != "" {
			t.Fatalf("未给 shm 覆盖时应保留空值（不渲染显式卷）: %q", got)
		}
	})

	t.Run("equal quantity in different unit allowed", func(t *testing.T) {
		p, err := testAssembler(c).Assemble(context.Background(), newManifest(domain.ResourceRequest{CPU: "2000m", Memory: "4096Mi"}),
			"t-20261217-SHM5", "dev", "", nil)
		if err != nil {
			t.Fatalf("等值不同单位应通过: %v", err)
		}
		got := p.Resolved.Runners[0].Resources
		if got.CPU != "2000m" || got.Memory != "4096Mi" {
			t.Fatalf("应冻结 Manifest 原始单位: %+v", got)
		}
	})

	bad := []struct {
		name string
		res  domain.ResourceRequest
		path string
		code string
	}{
		{"zero shm", domain.ResourceRequest{Shm: "0"}, "runners[0].resources.shm", domain.IssueCodeInputSyntax},
		{"negative shm", domain.ResourceRequest{Shm: "-1Gi"}, "runners[0].resources.shm", domain.IssueCodeInputSyntax},
		{"zero cpu", domain.ResourceRequest{CPU: "0"}, "runners[0].resources.cpu", domain.IssueCodeInputSyntax},
		{"negative memory", domain.ResourceRequest{Memory: "-1Gi"}, "runners[0].resources.memory", domain.IssueCodeInputSyntax},
		{"lower memory by unit conversion", domain.ResourceRequest{Memory: "4095Mi"}, "runners[0].resources.memory", domain.IssueCodeUnsupported},
	}
	for i, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			res := tc.res
			_, err := testAssembler(c).Assemble(context.Background(), newManifest(res),
				fmt.Sprintf("t-20261217-SHMX%d", i), "dev", "", nil)
			var ve *domain.ValidationError
			if !errAs(err, &ve) {
				t.Fatalf("期望 ValidationError，实际 %T %v", err, err)
			}
			found := false
			for _, is := range ve.Issues {
				if is.Path == tc.path && is.Code == tc.code {
					found = true
				}
			}
			if !found {
				t.Fatalf("缺少 issue %s/%s；实际 %+v", tc.path, tc.code, ve.Issues)
			}
		})
	}
}

func TestAssembleExportKeyDup(t *testing.T) {
	c := catalogWithBuiltin()
	c.specs["dup-a@1.0.0"] = func() domain.RunnerSpec {
		s := testSpec("dup-a", "1.0.0", "test")
		s.Exports = []string{"SHARED_KEY"}
		return s
	}()
	c.specs["dup-b@1.0.0"] = func() domain.RunnerSpec {
		s := testSpec("dup-b", "1.0.0", "test")
		s.Exports = []string{"SHARED_KEY"}
		return s
	}()
	m := baseManifest()
	m.Task.Runners = []RunnerInput{
		{Name: "a", Runner: "dup-a", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
		{Name: "b", Runner: "dup-b", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
	}
	_, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-FFFF", "dev", "", nil)
	var ve *domain.ValidationError
	if !errAs(err, &ve) {
		t.Fatalf("期望 ValidationError: %v", err)
	}
	found := false
	for _, is := range ve.Issues {
		if is.Code == domain.IssueCodeExportDupKey {
			found = true
		}
	}
	if !found {
		t.Fatalf("缺少 EXPORT_KEY_DUP issue: %+v", ve.Issues)
	}
}

func TestAssembleConsumesClosureViaUpstreamExport(t *testing.T) {
	c := catalogWithBuiltin()
	c.specs["producer@1.0.0"] = func() domain.RunnerSpec {
		s := testSpec("producer", "1.0.0", "test")
		s.Exports = []string{"DATASET_REF"}
		return s
	}()
	c.specs["consumer@1.0.0"] = func() domain.RunnerSpec {
		s := testSpec("consumer", "1.0.0", "test")
		s.Consumes = []string{"DATASET_REF"}
		return s
	}()
	m := baseManifest()
	m.Task.Runners = []RunnerInput{
		{Name: "p", Runner: "producer", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
		{Name: "c", Runner: "consumer", Version: "1.0.0", Execution: ExecutionSpec{Profile: "k8s-npu"}},
	}
	if _, err := testAssembler(c).Assemble(context.Background(), m, "t-20261110-GGGG", "dev", "", nil); err != nil {
		t.Fatalf("上游导出应闭合 consumes: %v", err)
	}
}

func TestParseManifestYAMLAndJSON(t *testing.T) {
	y := []byte("task:\n  name: demo\n  service:\n    url: http://x:8000/v1\n  runners:\n    - name: a\n      runner: r\n      version: 1.0.0\n      execution:\n        profile: p\n")
	m, err := ParseManifest(y)
	if err != nil {
		t.Fatalf("yaml parse: %v", err)
	}
	if m.Task.Name != "demo" || len(m.Task.Runners) != 1 {
		t.Fatalf("yaml 结构不符: %+v", m.Task)
	}
	j := []byte(`{"task":{"name":"demo","service":{"url":"http://x:8000/v1"},"runners":[{"name":"a","runner":"r","version":"1.0.0","execution":{"profile":"p"}}]}}`)
	m2, err := ParseManifest(j)
	if err != nil {
		t.Fatalf("json parse: %v", err)
	}
	if m2.Task.Name != "demo" {
		t.Fatalf("json 结构不符")
	}
}

func TestFailureFromOutcome(t *testing.T) {
	s := &Scheduler{}
	f := s.failureFromOutcome(nil, ports.JobOutcome{Phase: "timeout", Message: "took too long"})
	if f.Code != domain.CodeRunnerTimeout || !f.Retryable {
		t.Fatalf("timeout 归类错误: %+v", f)
	}
	// rr 为 nil 时没有冻结时限可带：Message 退回通用句，不带 timeout_seconds
	if _, ok := f.Detail["timeout_seconds"]; ok {
		t.Fatalf("rr=nil 不应编造 timeout_seconds: %+v", f.Detail)
	}
	if f.Detail["source"] != "executor" || f.Detail["executor_message"] != "took too long" {
		t.Fatalf("应标明来源与 executor 原因: %+v", f.Detail)
	}

	// #160：带 rr 时 Message 写明到点的时限，Detail 带 timeout_seconds 与平台上界——
	// 用户看到「10m 到点」能立刻分清是自己设的（提交体）还是平台默认的。
	s.cfg.RunnerTimeoutMax = 24 * time.Hour
	rr := &store.RunnerRun{TimeoutSeconds: 600}
	f = s.failureFromOutcome(rr, ports.JobOutcome{Phase: "timeout"})
	if f.Detail["timeout_seconds"] != 600 || f.Detail["platform_max_seconds"] != 86400 {
		t.Fatalf("应带冻结时限与平台上界: %+v", f.Detail)
	}
	if !strings.Contains(f.Message, "10m") || !strings.Contains(f.Message, "timeout_seconds=600") {
		t.Fatalf("Message 应写明到点的时限: %q", f.Message)
	}

	ec := int32(2)
	f = s.failureFromOutcome(nil, ports.JobOutcome{Phase: "failed", Message: "boom", ExitCode: &ec})
	if f.Code != domain.CodeRunnerNonzeroExit {
		t.Fatalf("非零退出应 RUNNER_NONZERO_EXIT: %+v", f)
	}
	f = s.failureFromOutcome(nil, ports.JobOutcome{Phase: "failed", Message: "evicted"})
	if f.Code != domain.CodeInternalError {
		t.Fatalf("无退出码失败应 INTERNAL_ERROR: %+v", f)
	}
}

func TestHumanDuration(t *testing.T) {
	cases := map[int]string{4 * 3600: "4h", 24 * 3600: "24h", 600: "10m", 1800: "30m", 90: "90s", 1: "1s", 3661: "3661s"}
	for in, want := range cases {
		if got := humanDuration(in); got != want {
			t.Errorf("humanDuration(%d) = %q, want %q", in, got, want)
		}
	}
}

func errAs(err error, target any) bool {
	return errors.As(err, target)
}

// ---- 平台默认绑定：Runner 必填的 secret 变量在 Task 没给时，按同名已登记凭据引用绑定 ----

// secretCatalog 的 genet-deploy / genet-clean 与真实 runner.yaml 一样声明必填的 GENET_API_KEY。
func secretCatalog() *fakeCatalog {
	c := catalogWithBuiltin()
	deploy := builtin(builtinDeployName)
	deploy.Env = map[string]domain.EnvVar{
		"GENET_API_KEY":     {Required: true, Secret: true},
		"AG_GENET_BASE_URL": {Required: true},
		"ENDPOINT_API_KEY":  {Secret: true}, // 可选凭据：不自动绑定
	}
	deploy.Exports = []string{EnvServedURL, EnvServedModelName, EnvModelPath, EnvDeployRef}
	c.specs[builtinDeployName+"@1.0.0"] = deploy
	clean := builtin(builtinCleanName)
	clean.Env = map[string]domain.EnvVar{"GENET_API_KEY": {Required: true, Secret: true}}
	c.specs[builtinCleanName+"@1.0.0"] = clean
	return c
}

// refLookup 是 SecretRefLookup 的假实现：refs 里有的名字才算已登记。
func refLookup(refs map[string]SecretRefLocation) func(context.Context, string) (SecretRefLocation, bool, error) {
	return func(_ context.Context, name string) (SecretRefLocation, bool, error) {
		loc, ok := refs[name]
		return loc, ok, nil
	}
}

func secretEnvOf(t *testing.T, p *Pipeline) map[string]map[string]string {
	t.Helper()
	var refs []map[string]string
	if err := json.Unmarshal(p.Task.SecretEnv, &refs); err != nil {
		t.Fatalf("secret_env 不是 JSON 数组：%v（%s）", err, p.Task.SecretEnv)
	}
	out := map[string]map[string]string{}
	for _, r := range refs {
		out[r["name"]] = r
	}
	return out
}

func deployManifestNoSecrets() *Manifest {
	return &Manifest{Task: TaskBody{
		Name:    "demo",
		Deploy:  &DeployManifest{Runner: builtinDeployName, Version: "1.0.0", Input: "model: Qwen3-32B\n"},
		Runners: []RunnerInput{},
	}}
}

func TestAssembleDefaultSecretBinding(t *testing.T) {
	a := testAssembler(secretCatalog())
	a.SecretRefLookup = refLookup(map[string]SecretRefLocation{
		"GENET_API_KEY": {Namespace: "argus", SecretName: "argus-genet", Key: "api-key"},
	})
	a.RunnerNamespace = "argus"
	p, err := a.Assemble(context.Background(), deployManifestNoSecrets(), "t-20261210-AAAA", "dev", "", nil)
	if err != nil {
		t.Fatalf("提交体没给 GENET_API_KEY 时应按已登记的同名凭据引用自动绑定，得到：%v", err)
	}
	if len(p.DefaultSecrets) != 1 || p.DefaultSecrets[0] != "GENET_API_KEY" {
		t.Fatalf("DefaultSecrets = %v，应为 [GENET_API_KEY]", p.DefaultSecrets)
	}
	env := secretEnvOf(t, p)
	if ref := env["GENET_API_KEY"]; ref["secret_ref"] != "argus-genet/api-key" || ref["source"] != SecretSourcePlatform {
		t.Fatalf("默认绑定应落 <secret_name>/<key> 并标记 source=platform，得到 %v", ref)
	}
	// 可选凭据不自动绑定；非敏感必填变量（AG_GENET_BASE_URL，来自平台配置）不在提交期查。
	if _, ok := env["ENDPOINT_API_KEY"]; ok {
		t.Fatalf("可选凭据不应自动绑定：%v", env)
	}
	// tasks.manifest 保持提交原文：默认绑定不回填。
	if strings.Contains(string(p.Task.Manifest), "argus-genet") || strings.Contains(string(p.Task.Manifest), "secret_ref") {
		t.Fatalf("默认绑定不得改写提交原文 manifest：%s", p.Task.Manifest)
	}
}

func TestAssembleExplicitSecretWinsOverDefault(t *testing.T) {
	a := testAssembler(secretCatalog())
	a.SecretRefLookup = refLookup(map[string]SecretRefLocation{
		"GENET_API_KEY": {Namespace: "argus", SecretName: "argus-genet", Key: "api-key"},
	})
	a.RunnerNamespace = "argus"
	m := deployManifestNoSecrets()
	m.Task.Secrets = map[string]string{"GENET_API_KEY": "team-a/genet-key"}
	p, err := a.Assemble(context.Background(), m, "t-20261210-AAAA", "dev", "", nil)
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	if len(p.DefaultSecrets) != 0 {
		t.Fatalf("显式给了 secrets 时不应有默认绑定：%v", p.DefaultSecrets)
	}
	if ref := secretEnvOf(t, p)["GENET_API_KEY"]; ref["secret_ref"] != "team-a/genet-key" || ref["source"] != "" {
		t.Fatalf("显式引用应原样生效、不带 source，得到 %v", ref)
	}
}

// 以前注入的 deploy / clean 行不查必填凭据：缺 GENET_API_KEY 要到 runner 运行才失败。
// 现在提交时就报出来，并说明两条修法。
func TestAssembleRequiredSecretOfInjectedRows(t *testing.T) {
	a := testAssembler(secretCatalog()) // 没有登记任何凭据引用
	a.RunnerNamespace = "argus"
	_, err := a.Assemble(context.Background(), deployManifestNoSecrets(), "t-20261210-AAAA", "dev", "", nil)
	var ve *domain.ValidationError
	if !errAs(err, &ve) {
		t.Fatalf("缺必填凭据应返回 ValidationError，得到 %v", err)
	}
	joined := ""
	for _, is := range ve.Issues {
		joined += is.Code + ":" + is.Message + "\n"
	}
	if !strings.Contains(joined, domain.IssueCodeSecretRequired) || !strings.Contains(joined, "GENET_API_KEY") ||
		!strings.Contains(joined, "POST /admin/secrets") {
		t.Fatalf("应报 SECRET_REQUIRED 并说明如何登记：%s", joined)
	}

	// 登记项在别的命名空间：Secret 只能同命名空间引用，不能硬绑（Job 会卡在 CreateContainerConfigError）。
	a.SecretRefLookup = refLookup(map[string]SecretRefLocation{
		"GENET_API_KEY": {Namespace: "argus-genet", SecretName: "argus-genet", Key: "api-key"},
	})
	_, err = a.Assemble(context.Background(), deployManifestNoSecrets(), "t-20261210-AAAA", "dev", "", nil)
	if !errAs(err, &ve) {
		t.Fatalf("登记项在别的命名空间应拒绝，得到 %v", err)
	}
	joined = ""
	for _, is := range ve.Issues {
		joined += is.Message + "\n"
	}
	if !strings.Contains(joined, "argus-genet") || !strings.Contains(joined, "Runner 运行在 argus") {
		t.Fatalf("应说明命名空间不一致：%s", joined)
	}

	// 用户 runner 的必填凭据同样适用默认绑定。
	c := secretCatalog()
	acc := testSpec("aisbench-acc", "1.0.0", "test")
	acc.Env = map[string]domain.EnvVar{"GENET_API_KEY": {Required: true, Secret: true}}
	c.specs["aisbench-acc@1.0.0"] = acc
	a = testAssembler(c)
	a.SecretRefLookup = refLookup(map[string]SecretRefLocation{
		"GENET_API_KEY": {Namespace: "argus", SecretName: "argus-genet", Key: "api-key"},
	})
	a.RunnerNamespace = "argus"
	m := baseManifest()
	m.Task.Runners[0].Input = `{"dataset":"/data/a"}`
	if _, err := a.Assemble(context.Background(), m, "t-20261210-AAAA", "dev", "", nil); err != nil {
		t.Fatalf("用户 runner 的必填凭据也应默认绑定：%v", err)
	}
}

// #415 (admin-managed defaults): task authors must not supply the swe-bench
// service URL or token. URL comes from admin defaults/runner default at Job
// render time; token comes from an admin-registered secret ref and is
// auto-bound at submit. Missing admin token config still fails loudly.
func TestAssembleSweBenchRequiredEnvAtSubmit(t *testing.T) {
	c := catalogWithBuiltin()
	spec := testSpec("swe-bench", "0.5.0", "test")
	spec.Env = map[string]domain.EnvVar{
		"AG_SWE_BENCH_SERVICE_URL": {Required: false, Default: "http://swe-bench-service.argus-swe.svc:8080"},
		"SWE_BENCH_SERVICE_TOKEN":  {Required: true, Secret: true},
	}
	c.specs["swe-bench@0.5.0"] = spec
	a := testAssembler(c)
	a.RunnerNamespace = "argus"
	m := baseManifest()
	m.Task.Precheck = json.RawMessage(`"off"`)
	m.Task.Runners = []RunnerInput{{
		Name: "swe-bench", Runner: "swe-bench", Version: "0.5.0",
		Execution: ExecutionSpec{Profile: "k8s-npu"}, Input: `{"limit":1,"step_limit":50}`,
	}}
	_, err := a.Assemble(context.Background(), m, "t-swe-required", "dev", "", nil)
	var ve *domain.ValidationError
	if !errAs(err, &ve) {
		t.Fatalf("缺少管理员登记的 token 默认凭据应返回 ValidationError，得到 %v", err)
	}
	joined := ""
	for _, is := range ve.Issues {
		joined += is.Code + ":" + is.Message + "\n"
	}
	if strings.Contains(joined, "AG_SWE_BENCH_SERVICE_URL") || strings.Contains(joined, domain.IssueCodeEnvMissing) {
		t.Fatalf("URL 是管理员维护的默认值，不应要求 Task 提交：%s", joined)
	}
	if !strings.Contains(joined, domain.IssueCodeSecretRequired) || !strings.Contains(joined, "SWE_BENCH_SERVICE_TOKEN") {
		t.Fatalf("管理员未登记 token 默认凭据时应报 SECRET_REQUIRED：%s", joined)
	}
	// With a registered same-name secret ref in the Runner namespace, submit
	// validates with NO task env / secrets at all; the platform auto-binds it.
	a.SecretRefLookup = refLookup(map[string]SecretRefLocation{
		"SWE_BENCH_SERVICE_TOKEN": {Namespace: "argus", SecretName: "swe-bench-service-secret", Key: "token"},
	})
	p, err := a.Assemble(context.Background(), m, "t-swe-required", "dev", "", nil)
	if err != nil {
		t.Fatalf("登记 token 默认凭据后，无 Task env/secrets 也应通过提交校验：%v", err)
	}
	if len(p.DefaultSecrets) != 1 || p.DefaultSecrets[0] != "SWE_BENCH_SERVICE_TOKEN" {
		t.Fatalf("DefaultSecrets = %v，应为 [SWE_BENCH_SERVICE_TOKEN]", p.DefaultSecrets)
	}
	if ref := secretEnvOf(t, p)["SWE_BENCH_SERVICE_TOKEN"]; ref["secret_ref"] != "swe-bench-service-secret/token" || ref["source"] != SecretSourcePlatform {
		t.Fatalf("默认绑定应为 swe-bench-service-secret/token (platform)，得到 %v", ref)
	}
}

// issue #246：runner 级 env 的校验与冻结。合法键落 runner_runs.env；
// AG_ 前缀（平台保留）与非法键名在提交期拒绝。
func TestAssembleRunnerEnv(t *testing.T) {
	m := baseManifest()
	m.Task.Runners[0].Env = map[string]string{
		"CUSTOM_MODEL_PATH": "/models/DeepSeek-R1",
		"EMPTY_OK":          "",
	}
	a := testAssembler(catalogWithBuiltin())
	p, err := a.Assemble(context.Background(), m, "t-env", "tester", "", nil)
	if err != nil {
		t.Fatalf("合法 runner env 不应被拒: %v", err)
	}
	var user *store.RunnerRun
	for _, r := range p.Runners {
		if r.Name == "acc" {
			user = r
		}
	}
	if user == nil || len(user.Env) == 0 {
		t.Fatalf("runner env 未冻结进执行记录行: %+v", user)
	}
	var got map[string]string
	if err := json.Unmarshal(user.Env, &got); err != nil {
		t.Fatalf("env 不是合法 JSON: %v", err)
	}
	if got["CUSTOM_MODEL_PATH"] != "/models/DeepSeek-R1" || got["EMPTY_OK"] != "" {
		t.Fatalf("env 内容不符: %v", got)
	}

	// AG_ 前缀（平台保留）→ RESERVED_ENV_PREFIX
	m.Task.Runners[0].Env = map[string]string{"AG_MODEL_PATH": "/hijack"}
	_, err = a.Assemble(context.Background(), m, "t-env2", "tester", "", nil)
	ve, ok := err.(*domain.ValidationError)
	if !ok {
		t.Fatalf("AG_ 前缀应 VALIDATION_ERROR: %v", err)
	}
	found := false
	for _, is := range ve.Issues {
		if is.Code == domain.IssueCodeReservedEnvPrefix {
			found = true
		}
	}
	if !found {
		t.Fatalf("应报 RESERVED_ENV_PREFIX: %+v", ve.Issues)
	}

	// 非法键名 → INVALID_ENV_NAME
	m.Task.Runners[0].Env = map[string]string{"bad-name": "x"}
	_, err = a.Assemble(context.Background(), m, "t-env3", "tester", "", nil)
	ve, ok = err.(*domain.ValidationError)
	if !ok {
		t.Fatalf("非法键名应 VALIDATION_ERROR: %v", err)
	}
	found = false
	for _, is := range ve.Issues {
		if is.Code == domain.IssueCodeInvalidEnvName {
			found = true
		}
	}
	if !found {
		t.Fatalf("应报 INVALID_ENV_NAME: %+v", ve.Issues)
	}
}
