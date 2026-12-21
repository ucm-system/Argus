package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/executor"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/report"
	"github.com/ucm-system/testplane/server/internal/store"
)

// exports 收割流水线（C-5.4，仅 succeeded 的 runner）：
//
//	a. 读 $AG_OUTPUT_DIR/exports.env（= attempts/<n>/runners/<seq>/exports.env）；
//	b. 词法校验（report.ParseExportsEnv）：任何一行不合格 → 整体拒绝收割，runner 判
//	   failed（EXPORT_INVALID）；
//	c. 落库落档：写 attempts/<n>/exports/<seq>.exports.env，exports_ref 由 FinishRunnerRun
//	   与状态推进同事务落库；
//	d. 合并注入：收割到的 KV 按 seq 升序并入"当前导出集合"，渲染 seq+1 的 Job env 时
//	   先到者胜（renderRunnerEnv）。
//
// 失败（退出码 ≠ 0）或 SKIPPED 的 runner 不收割。clean/deploy 角色同样收割
//（service-deploy 的四件套 AG_SERVED_* / AG_DEPLOY_REF 就走这条链路，§5.12）。

// harvestExports 执行一次收割：返回落档引用（相对 Task 目录）与 keys 列表。
// 词法不合格返回 EXPORT_INVALID 的 Failure（调用方据此判 runner 失败）。
func (s *Scheduler) harvestExports(ctx context.Context, k domain.RunnerKey, role, runnerOutDir string, artifactName ...string) (string, []string, []report.ExportKV, *domain.Failure) {
	path := filepath.Join(runnerOutDir, "exports.env")
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			// 没有 exports 是合法的：不是所有 runner 都导出（纯探测类常常没有）。
			return "", nil, nil, nil
		}
		return "", nil, nil, &domain.Failure{
			Code:      domain.CodeInternalError,
			Message:   fmt.Sprintf("读取 exports.env 失败: %v", err),
			Retryable: false,
			Detail:    map[string]any{"runner_seq": k.Seq},
		}
	}
	kvs, perr := report.ParseExportsEnv(string(raw))
	if perr != nil {
		return "", nil, nil, &domain.Failure{
			Code:      domain.CodeExportInvalid,
			Message:   perr.Error(),
			Retryable: false,
			Detail:    map[string]any{"runner_seq": k.Seq, "file": "exports.env"},
		}
	}

	// 凭据不进 exports（§5.12）：值命中 Task 级 secret 引用的明文时拒绝该行。
	// 平台已知明文仅 Task env（secrets 只存引用、平台无明文可比），这里只做这一处比对。
	if f := s.rejectCredentialLines(ctx, k, kvs); f != nil {
		return "", nil, nil, f
	}

	// 落档：exports/<可读执行名>.exports.env；旧 attempt 保留原布局。
	ref := fmt.Sprintf("attempts/%d/exports/%d.exports.env", k.AttemptNo, k.Seq)
	if k.AttemptNo == 1 && len(artifactName) > 0 && artifactName[0] != "" {
		ref = artifactpath.ExportRef(artifactName[0])
	}
	dst := s.taskDir(k.TaskID) + "/" + ref
	var b strings.Builder
	for _, kv := range kvs {
		b.WriteString(kv.Key + "=" + kv.Value + "\n")
	}
	if err := osWriteFileAtomic(dst, []byte(b.String())); err != nil {
		return "", nil, nil, &domain.Failure{
			Code:      domain.CodeInternalError,
			Message:   fmt.Sprintf("exports 落档失败: %v", err),
			Retryable: false,
			Detail:    map[string]any{"runner_seq": k.Seq, "ref": ref},
		}
	}
	keys := report.KVKeys(kvs)
	return ref, keys, kvs, nil
}

// harvestKeys 暴露收割 KV 给调用方（Endpoint 回填用）。
func harvestKeys(kvs []report.ExportKV) []report.ExportKV { return kvs }

// rejectCredentialLines 拒绝把 Task 级 env 里的明文凭据写进 exports（§5.12）。
func (s *Scheduler) rejectCredentialLines(ctx context.Context, k domain.RunnerKey, kvs []report.ExportKV) *domain.Failure {
	t, err := s.st.Tasks.Get(ctx, nil, k.TaskID)
	if err != nil {
		return nil // 读不到 Task 配置时放行：收割校验不应阻塞主流程
	}
	var taskEnv map[string]string
	_ = json.Unmarshal(t.Env, &taskEnv)
	if len(taskEnv) == 0 {
		return nil
	}
	for _, kv := range kvs {
		for envKey, val := range taskEnv {
			if val == "" || kv.Value != val {
				continue
			}
			// 值与某个 Task 级 env 明文完全一致：按凭据处理（除非它本来就是公开参数值）。
			// issue #171：判据以该 Runner 自己的 runner.yaml env 声明为准——secret:false 的
			// 变量（如 mock-deploy 的 AG_ENDPOINT_URL / AG_ENDPOINT_MODEL）导出到 AG_SERVED_*
			// 是主路径，不能被误判成凭据泄漏；平台保留名单只作为旧 Runner 的兜底。
			if isPublicParamEnv(envKey) || runnerEnvIsPublic(s.runnerEnvDecl(ctx, k), envKey) {
				continue
			}
			return &domain.Failure{
				Code:      domain.CodeExportInvalid,
				Message:   fmt.Sprintf("exports.env 的 key %s 的值命中 Task 级环境变量 %s 的明文（凭据不得进入 exports，§5.12）", kv.Key, envKey),
				Retryable: false,
				Detail:    map[string]any{"runner_seq": k.Seq, "key": kv.Key},
			}
		}
	}
	return nil
}

// runnerEnvDecl 读取该执行记录对应 Runner 版本冻结的 env 声明（key → EnvVar）。
// 读不到（旧数据 / 无 registry 行 / 坏 JSON）返回 nil，调用方回落平台保留名单。
func (s *Scheduler) runnerEnvDecl(ctx context.Context, k domain.RunnerKey) map[string]domain.EnvVar {
	if s.st == nil {
		return nil
	}
	rr, err := s.st.RunnerRuns.Get(ctx, nil, k)
	if err != nil || rr == nil {
		return nil
	}
	rn, err := s.st.Runners.Get(ctx, nil, rr.RunnerName, rr.RunnerVersion)
	if err != nil || rn == nil || len(rn.EnvDecl) == 0 {
		return nil
	}
	var decl map[string]domain.EnvVar
	if err := json.Unmarshal(rn.EnvDecl, &decl); err != nil {
		return nil
	}
	return decl
}

// runnerEnvIsPublic 报告 env 变量是否由该 Runner 显式声明为 secret:false（公开参数）。
// 未声明的变量不豁免——Task env 里的未知明文仍按原启发式视为凭据风险。
func runnerEnvIsPublic(decl map[string]domain.EnvVar, key string) bool {
	d, ok := decl[key]
	return ok && !d.Secret
}

func isPublicParamEnv(key string) bool {
	switch key {
	case EnvServedURL, EnvServedModelName, EnvModelPath, EnvDeployRef,
		EnvTaskID, EnvAttempt, EnvRunnerSeq, EnvParamsFile, EnvOutputDir:
		return true
	}
	return strings.HasPrefix(key, "AG_LOG") || strings.HasPrefix(key, "LOG_")
}

// backfillDeployEndpoint 把 service-deploy 收割的四件套投影成 tasks.Endpoint（03 §4.3：
// Endpoint 的 url 只取 deploy exports 收割值，平台不按角色推导主 URL）。
func (s *Scheduler) backfillDeployEndpoint(ctx context.Context, k domain.RunnerKey, kvs []report.ExportKV) {
	get := func(key string) string {
		for _, kv := range kvs {
			if kv.Key == key {
				return kv.Value
			}
		}
		return ""
	}
	url := get(EnvServedURL)
	if url == "" {
		return
	}
	// 端点来源 = deploy 角色执行记录的 runner 名（冻结在 tasks.deploy 的 runner 引用；
	// deploy/clean 解耦后平台不按 provider 命名——历史行没有 runner 键时退 "deploy"）。
	source := "deploy"
	if t, err := s.st.Tasks.Get(ctx, nil, k.TaskID); err == nil && t != nil && len(t.Deploy) > 0 {
		var dd domain.DeployDoc
		if json.Unmarshal(t.Deploy, &dd) == nil && dd.Runner != "" {
			source = dd.Runner
		}
	}
	ep := domain.Endpoint{
		Key:       domain.NormalizeEndpointKey(url),
		BaseURL:   url,
		ModelName: get(EnvServedModelName),
		ModelPath: get(EnvModelPath),
		DeployRef: get(EnvDeployRef),
		Source:    source,
	}
	raw, err := json.Marshal(ep)
	if err != nil {
		return
	}
	if err := s.st.InTx(ctx, func(tx pgx.Tx) error {
		return s.st.Tasks.SetEndpoint(ctx, tx, k.TaskID, raw)
	}); err != nil {
		s.logf("orchestrator: WARN endpoint backfill %s: %v", k.TaskID, err)
	}
}

// writeRunnerLogStream 把 runner 日志流落到 <logsDir>/stdout.log：
//   - 先写临时文件，成功后才原子改名；任何失败都删临时文件，绝不触碰已有 stdout.log；
//   - 改名之前校验临时文件内容：整段是 K8s/containerd 错误响应（#363）时返回
//     *executor.K8sLogError，丢弃临时文件，不把错误文本写成正文、也不覆盖已有真实日志。
//
// 返回 written 表示是否真正写了 stdout.log。
func writeRunnerLogStream(logsDir string, rc io.Reader) (bool, error) {
	if err := os.MkdirAll(logsDir, 0o770); err != nil {
		return false, err
	}
	tmpPath := filepath.Join(logsDir, AttemptLogFileName+".tmp")
	finalPath := filepath.Join(logsDir, AttemptLogFileName)
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return false, err
	}
	cleanup := func() {
		if f != nil {
			_ = f.Close()
			f = nil
		}
		_ = os.Remove(tmpPath)
	}
	if _, err := io.Copy(f, rc); err != nil {
		cleanup()
		return false, err
	}
	if err := f.Close(); err != nil {
		f = nil
		cleanup()
		return false, err
	}
	f = nil
	// 内容校验（#363）：错误响应可能来自旧版本 executor 或任意 Executor 实现，落盘前兜底。
	text, err := capturedLogErrorText(tmpPath)
	if err != nil {
		cleanup()
		return false, err
	}
	if text != "" {
		cleanup()
		return false, &executor.K8sLogError{Text: text}
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		cleanup()
		return false, err
	}
	return true, nil
}

// capturedLogErrorText 检查落盘前的内容是否整段为已知 K8s/containerd 错误文本；
// 返回 trim 后的错误原文，正常日志/超长文件返回空串。
func capturedLogErrorText(path string) (string, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if info.Size() == 0 || info.Size() > executor.MaxK8sLogErrorBytes {
		return "", nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	if executor.K8sLogErrorText(string(raw)) {
		return strings.TrimSpace(string(raw)), nil
	}
	return "", nil
}

// logRunnerLogsFailed 记录 runner 日志采集失败：K8s/containerd 错误响应单独一条
// 结构化 WARN（带 log_error 原文），其余维持既有 runner_logs_failed 告警。
func (s *Scheduler) logRunnerLogsFailed(k domain.RunnerKey, job string, err error) {
	var kerr *executor.K8sLogError
	if errors.As(err, &kerr) {
		s.logf("orchestrator: WARN runner_logs_rejected: %s job %s reason=k8s_error_text log_error=%q",
			k.ID(), job, kerr.Text)
		return
	}
	s.logf("orchestrator: WARN runner_logs_failed: %s job %s: %v", k.ID(), job, err)
}

// captureRunnerLogs 把容器 stdout/stderr 流写到 <task>/attempts/<n>/runners/<seq>/logs/stdout.log
// （temp + rename 原子落盘）。全程 best effort：失败只 WARN，绝不改状态（多留一个 Job 比丢
// 一份日志便宜）。K8s/containerd 错误响应文本会被拒绝并记结构化 log_error（#363），
// 不写 stdout.log、不覆盖已有真实日志。
func (s *Scheduler) captureRunnerLogs(k domain.RunnerKey, o ports.JobOutcome, artifactName ...string) {
	if s.cfg.StorageRoot == "" {
		return
	}
	s.logWG.Add(1)
	go func() {
		defer s.logWG.Done()
		ctx, cancel := context.WithTimeout(context.Background(), attemptLogTimeout)
		defer cancel()
		h := ports.JobHandle{Namespace: s.cfg.Namespace, JobName: o.Handle.JobName}
		// #417: if a runtime follower has been writing stdout.log since Job
		// start, wait for it to finish draining after terminal. If it wrote
		// a complete valid stream, do not open a second Logs() stream or
		// rename another file over stdout.log (keeps byte offsets stable for
		// running readers). Fall back to terminal Logs() on any failure.
		if follower := s.getRunnerLogFollower(o.Handle.JobName); follower != nil {
			follower.signalTerminal()
			wait := time.NewTimer(10 * time.Second)
			select {
			case <-follower.done:
			case <-ctx.Done():
			case <-wait.C:
				follower.cancel()
				select {
				case <-follower.done:
				case <-time.After(time.Second):
				}
			}
			wait.Stop()
			s.removeRunnerLogFollower(o.Handle.JobName)
			if wrote, ferr := follower.state(); wrote && ferr == nil {
				s.backfillRunnerLogRef(ctx, k, artifactName...)
				return
			}
		}
		rc, err := s.exec.Logs(ctx, h)
		if err != nil {
			s.logRunnerLogsFailed(k, h.JobName, err)
			return
		}
		if rc == nil {
			s.logf("orchestrator: WARN runner_logs_failed: %s job %s: executor returned a nil stream", k.ID(), h.JobName)
			return
		}
		defer rc.Close()

		logsDir := filepath.Join(s.runnerDir(k.TaskID, k.AttemptNo, k.Seq, artifactName...), "logs")
		written, err := writeRunnerLogStream(logsDir, rc)
		if err != nil {
			s.logRunnerLogsFailed(k, h.JobName, err)
			return
		}
		if !written {
			return
		}
		s.backfillRunnerLogRef(ctx, k, artifactName...)
	}()
}

func (s *Scheduler) backfillRunnerLogRef(ctx context.Context, k domain.RunnerKey, artifactName ...string) {
	if s.st == nil || s.st.RunnerRuns == nil {
		return
	}
	// log_ref 回填（终态已落库，引用事后补；空值不覆盖）。
	if err := s.st.RunnerRuns.SetPhysicalFacts(ctx, nil, k, store.PhysicalFacts{
		LogRef: ptr(relRunnerDir(k.AttemptNo, k.Seq, artifactName...) + "/logs/" + AttemptLogFileName),
	}); err != nil {
		s.logf("orchestrator: WARN log_ref_backfill %s: %v", k.ID(), err)
	}
}

// WaitLogCapture 等所有后台日志落盘结束（测试与优雅关闭用）。
func (s *Scheduler) WaitLogCapture() { s.logWG.Wait() }

func ptr[T any](v T) *T { return &v }
