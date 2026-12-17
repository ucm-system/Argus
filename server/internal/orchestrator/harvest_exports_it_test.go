package orchestrator

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/ucm-system/testplane/server/internal/dbtest"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/report"
	"github.com/ucm-system/testplane/server/internal/store"
)

func TestRunnerEnvIsPublic(t *testing.T) {
	decl := map[string]domain.EnvVar{
		"AG_ENDPOINT_MODEL": {Secret: false},
		"MY_SECRET":         {Secret: true},
	}
	if !runnerEnvIsPublic(decl, "AG_ENDPOINT_MODEL") {
		t.Fatal("secret:false 的声明应视为公开参数")
	}
	if runnerEnvIsPublic(decl, "MY_SECRET") {
		t.Fatal("secret:true 的声明不能豁免")
	}
	if runnerEnvIsPublic(decl, "UNDECLARED") {
		t.Fatal("未声明的变量不能豁免")
	}
	if runnerEnvIsPublic(nil, "AG_ENDPOINT_MODEL") {
		t.Fatal("无声明的旧 Runner 不能凭名字豁免")
	}
}

// issue #171：exports 凭据保护必须按 Runner 的 runner.yaml env 声明判定——
// secret:false 的公开参数（如 deploy 的 AG_ENDPOINT_URL/AG_ENDPOINT_MODEL）同值导出
// 不能被误判为凭据；显式 secret:true / 未声明的 Task env 同值仍应拒绝。
func TestIT_RejectCredentialLinesUsesRunnerEnvDecl(t *testing.T) {
	dsn, err := dbtest.URL("orchestrator")
	if err != nil {
		t.Fatalf("dbtest.URL: %v", err)
	}
	if dsn == "" {
		t.Skip("AG_TEST_DATABASE_URL 未设置，跳过需要 Postgres 的 exports 凭据保护测试")
	}
	ctx := context.Background()
	if _, err := dbtest.ResetSchema(ctx, dsn); err != nil {
		t.Fatalf("reset schema: %v", err)
	}
	st, err := store.New(ctx, dsn, 4)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	t.Cleanup(st.Close)

	envDecl, _ := json.Marshal(map[string]domain.EnvVar{
		"AG_ENDPOINT_MODEL": {Secret: false},
		"AG_ENDPOINT_URL":   {Secret: false},
		"MY_SECRET":         {Secret: true},
	})
	if err := st.Runners.Upsert(ctx, nil, &store.Runner{
		Name: "mock-deploy-171", Version: "1.0.0", DisplayName: "mock-deploy",
		Description: "exports credential regression", Role: string(domain.RoleDeploy), Builtin: true,
		OnFailure: domain.OnFailureAbortTask, InputFormat: domain.InputFormatJSONL,
		Image: "img:1", EnvDecl: envDecl, SourceFile: "test", ContentSHA: "sha-171",
		RegisteredBy: "it",
	}); err != nil {
		t.Fatalf("Runners.Upsert: %v", err)
	}

	mkTask := func(env map[string]string) domain.RunnerKey {
		now := time.Now()
		taskID := store.NewTaskID(now)
		envRaw, _ := json.Marshal(env)
		task := &store.Task{
			ID: taskID, Name: "exports-171",
			Manifest:    []byte(`{"task":{"name":"exports-171","deploy":{"runner":"mock-deploy-171","version":"1.0.0"},"runners":[]}}`),
			Resolved:    []byte(`{"precheck":{"injected":false},"runners":[],"schema_version":"2.0"}`),
			Env:         envRaw,
			SecretEnv:   []byte(`[]`),
			SubmittedBy: "it",
		}
		runners := []*store.RunnerRun{{
			Seq: 1, Name: "mock-deploy-171", RunnerName: "mock-deploy-171", RunnerVersion: "1.0.0",
			Role: domain.RoleDeploy, ImageRef: "img:1", Profile: "k8s-npu",
			InputRef: "attempts/1/input/1", OnFailure: domain.OnFailureAbortTask,
			TimeoutSeconds: 3600, Status: string(domain.RunnerPending),
		}}
		if _, _, err := st.SubmitTask(ctx, store.SubmitParams{Task: task, Runners: runners, Actor: "it"}); err != nil {
			t.Fatalf("SubmitTask: %v", err)
		}
		return domain.RunnerKey{TaskID: taskID, AttemptNo: 1, Seq: 1}
	}
	s := &Scheduler{st: st}

	t.Run("declared secret:false public parameter is exempt", func(t *testing.T) {
		k := mkTask(map[string]string{"AG_ENDPOINT_MODEL": "qwen3-32b"})
		f := s.rejectCredentialLines(ctx, k, []report.ExportKV{{Key: "AG_SERVED_MODEL_NAME", Value: "qwen3-32b"}})
		if f != nil {
			t.Fatalf("公开参数同值导出不应判 EXPORT_INVALID: %+v", f)
		}
	})
	t.Run("AG_ENDPOINT_URL public parameter is exempt", func(t *testing.T) {
		k := mkTask(map[string]string{"AG_ENDPOINT_URL": "http://mock-llm:18080/v1"})
		f := s.rejectCredentialLines(ctx, k, []report.ExportKV{{Key: "AG_SERVED_URL", Value: "http://mock-llm:18080/v1"}})
		if f != nil {
			t.Fatalf("AG_ENDPOINT_URL 公开参数同值导出不应判 EXPORT_INVALID: %+v", f)
		}
	})
	t.Run("secret:true declared env is still rejected", func(t *testing.T) {
		k := mkTask(map[string]string{"MY_SECRET": "s3cr3t"})
		f := s.rejectCredentialLines(ctx, k, []report.ExportKV{{Key: "AG_SERVED_URL", Value: "s3cr3t"}})
		if f == nil || f.Code != domain.CodeExportInvalid {
			t.Fatalf("secret:true 同值导出应判 EXPORT_INVALID: %+v", f)
		}
	})
	t.Run("undeclared Task env is still rejected", func(t *testing.T) {
		k := mkTask(map[string]string{"RANDOM_TOKEN": "s3cr3t"})
		f := s.rejectCredentialLines(ctx, k, []report.ExportKV{{Key: "AG_SERVED_URL", Value: "s3cr3t"}})
		if f == nil || f.Code != domain.CodeExportInvalid {
			t.Fatalf("未声明的 Task env 同值导出应判 EXPORT_INVALID: %+v", f)
		}
	})
}
