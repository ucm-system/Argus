package api

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// issue #389：deploy.input / 显式 precheck.input 的 input_cardinality=single 校验，
// dry_run 与正式提交共用同一次 Assemble，必须返回一致的 400 VALIDATION_ERROR +
// detail.issues（TOO_MANY_RECORDS、正确 path 与行号），正式提交不得落库。
func TestIT_DeployAndExplicitPrecheckCardinalityOnDryRunAndSubmit(t *testing.T) {
	srv, st, cleanup := integrationServer(t)
	defer cleanup()
	ctx := context.Background()
	if err := st.SeedDefaults(ctx); err != nil {
		t.Fatalf("seed: %v", err)
	}
	cat := itTestCatalog()
	deploy := domain.RunnerSpec{
		Name: "mock-deploy", Version: "1.2.11", Role: domain.RoleDeploy,
		OnFailure: domain.OnFailureAbortTask, Entry: []string{"/runner/run.sh"},
		InputFormat: domain.InputFormatJSONL, InputCardinality: domain.InputCardinalitySingle,
		Image: "registry/argus/mock-deploy:1.2.11", CleanRunner: "mock-clean",
		Parameters: []domain.Param{{Name: "url", Type: "string"}},
	}
	clean := domain.RunnerSpec{
		Name: "mock-clean", Version: "1.0.0", Role: domain.RoleClean,
		OnFailure: domain.OnFailureAbortTask, Entry: []string{"/runner/run.sh"},
		InputFormat: domain.InputFormatJSONL, InputCardinality: domain.InputCardinalitySingle,
		Image: "registry/argus/mock-clean:1.0.0",
	}
	probe := domain.RunnerSpec{
		Name: "strict-probe", Version: "1.0.0", Role: domain.RolePreCheck,
		OnFailure: domain.OnFailureAbortTask, Entry: []string{"/runner/run.sh"},
		InputFormat: domain.InputFormatJSONL, InputCardinality: domain.InputCardinalitySingle,
		Image:      "registry/argus/strict-probe:1.0.0",
		Parameters: []domain.Param{{Name: "target", Type: "string"}},
	}
	cat.specs["mock-deploy@1.2.11"] = deploy
	cat.specs["mock-clean@1.0.0"] = clean
	cat.specs["strict-probe@1.0.0"] = probe
	cat.list[domain.RoleDeploy] = append(cat.list[domain.RoleDeploy], deploy)
	cat.list[domain.RoleClean] = append(cat.list[domain.RoleClean], clean)
	cat.list[domain.RolePreCheck] = append(cat.list[domain.RolePreCheck], probe)
	srv.assemble.Catalog = cat

	deployManifest, err := json.Marshal(map[string]any{
		"task": map[string]any{
			"name": "deploy-cardinality",
			"deploy": map[string]any{
				"runner": "mock-deploy", "version": "1.2.11",
				"input": "{\"url\":\"http://a/v1\"}\n{\"url\":\"http://b/v1\"}\n",
			},
			"precheck": "off",
			"runners":  []any{},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	precheckManifest, err := json.Marshal(map[string]any{
		"task": map[string]any{
			"name":    "precheck-cardinality",
			"service": map[string]any{"url": "http://10.0.0.10:8000/v1"},
			"precheck": map[string]any{
				"runner": "strict-probe", "version": "1.0.0",
				"execution": map[string]any{"profile": "k8s-npu"},
				"input":     "{\"target\":\"a\"}\n{\"target\":\"b\"}\n",
			},
			"runners": []any{},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		label, manifest, path string
		line                  int
	}{
		{"deploy", string(deployManifest), "task.deploy.input", 2},
		{"explicit-precheck", string(precheckManifest), "task.precheck.input", 2},
	}
	for _, c := range cases {
		for _, suffix := range []string{"?dry_run=true", "?dry_run=false", ""} {
			rec := srv.do(t, http.MethodPost, "/api/v1/tasks"+suffix, c.manifest)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s %q: status = %d，期望 400\n%s", c.label, suffix, rec.Code, rec.Body.String())
			}
			body := requireError(t, rec, http.StatusBadRequest, domain.CodeValidationError)
			issues, _ := detailOf(t, body)["issues"].([]any)
			if len(issues) != 1 {
				t.Fatalf("%s %q: issues = %v，期望 1 条 TOO_MANY_RECORDS", c.label, suffix, issues)
			}
			issue, _ := issues[0].(map[string]any)
			if issue["code"] != domain.IssueCodeTooManyRecords ||
				issue["path"] != c.path || int(issue["line"].(float64)) != c.line {
				t.Fatalf("%s %q: issue = %v，期望 TOO_MANY_RECORDS path=%s line=%d",
					c.label, suffix, issue, c.path, c.line)
			}
		}
	}
}
