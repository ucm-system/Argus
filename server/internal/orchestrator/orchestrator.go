// Package orchestrator 是编排层 v2：线性管道推进器（design/impl/control-plane.md §C-4 ~ §C-7）。
//
// v2 模型（D-66～D-70）：Run→Task、Task→runner 执行记录（(task_id, attempt_no, seq) 定位）。
// v1 的"门控 + 批量并发入池 + Deploy 阶段轮询 Genet + cleanup.policy + 同 Run 追加 Attempt"
// 全部取消（D-69/D-70）：
//
//   - Task 内 runner 严格串行（线性管道）：[service-deploy?] → [precheck?] → [test…] → [service-clean?]；
//     管道推进由 store.FinishRunnerRun 在同事务内完成（前一 runner 出终态 → 下一 runner 置 queued）；
//   - 部署/拆除 = 内置 service-deploy / service-clean runner 的 Job，平台不直连 Genet（D-70）；
//     部署可见性走 deploy-state.json 副本归档（archiveDeployState）；
//   - clean finally（C-5.7）：成功/失败/取消/超时四路径都排程 service-clean，失败只记
//     cleanup_failed 不改终态；
//   - abort_task 传播（C-5.5）：store.skipUpstreamRunners 批量 SKIPPED（传播到 clean 为止），
//     编排层随后排程 service-clean；
//   - 取消（C-6.1）= 停当前 runner → 推进到 clean → clean 完成落 canceled；
//   - 整 Task 重试（C-5.6）：store.RetryTask 新 attempt 全量重跑含 fresh deploy；
//   - 泄漏重放（§9.3）：POST /tasks/{id}/clean → 追加 service-clean-replay 执行记录。
//
// 分层约定（C-1/C-13）：外部 IO（K8s、NFS）在事务外调用；状态转移只经 store 的
// Kernel/门面/组合事务出口落库；编排层不做任何 SQL。
package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/ucm-system/testplane/server/internal/artifactpath"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/logcollect"
	"github.com/ucm-system/testplane/server/internal/ports"
	"github.com/ucm-system/testplane/server/internal/store"
)

const (
	DefaultDispatchInterval  = time.Second
	DefaultWatchdogInterval  = 10 * time.Second
	DefaultReconcileInterval = 30 * time.Second
	// DefaultGCInterval 是维护 tick（Job/Pod GC + clean 兜底对账）的默认周期
	//（execution §6.3：GC 每 10 分钟一轮的量级；本实现默认 5m）。
	DefaultGCInterval = 5 * time.Minute
	// DefaultDeploySampleInterval 是 deploy-state.json 的采样周期（C-5.3.2/D-31）：
	// 部署排队/部署中的状态轨迹要可见，30s 对账 tick 对短部署整段错过，用 5s 专采样。
	DefaultDeploySampleInterval = 5 * time.Second
	// DefaultMaxCandidates 是单轮候选上限（C-4.2 LIMIT 50）。
	DefaultMaxCandidates = 50
	// DefaultCancelSettleTimeout 是取消收口的兜底窗口（02 R7"2min 兜底"）：进入 cancelling 起超过
	// 这么久仍未收口，就不再等在执行的 clean，停掉它并落 canceled。
	DefaultCancelSettleTimeout = 2 * time.Minute
	// cleanupScanLimit 是单轮 clean 兜底对账扫描的行数上限。
	cleanupScanLimit = 100
	// AttemptLogFileName 是 runner 日志落盘的目标文件名（API 的 logs 端点直接读它）。
	AttemptLogFileName = "stdout.log"
	// attemptLogTimeout 是日志落盘的硬上限：不阻塞状态推进。
	attemptLogTimeout = 2 * time.Minute
	// jobCancelTimeout 是单次删 Job 的超时。
	jobCancelTimeout = 2 * time.Minute
)

// Config 是编排层配置（由 cmd/argusd 从 internal/config 投影）。
type Config struct {
	// Namespace 是 Job 所在 namespace（AG_EXECUTOR_NAMESPACE）。
	Namespace string
	// StorageRoot 是 controller 侧看到的 NFS 挂载点（<storage-root>）。
	StorageRoot string
	// GenetBaseURL 是 Genet OpenAPI 接入点（AG_GENET_BASE_URL），仅注入
	// role=deploy/clean 的 runner Job（§9.1、§12.4；D-70 平台不直连）。
	// deploy/clean 解耦后它只是**兜底**：接入点优先由 runner.yaml env 声明（default）
	// 与 Task env 决定（见 job.go renderRunnerEnv 的取值链），平台不按 runner 名特判。
	GenetBaseURL string
	// RunnerEnvDefaults 是管理员维护的非敏感 Runner env 兜底
	// （AG_RUNNER_ENV_DEFAULTS_JSON）：所有角色可用，Task/runner 级 env 与
	// 上游 exports 优先；用于 swe-bench-service URL 等不随 Task 变化的配置。
	RunnerEnvDefaults map[string]string
	// StoragePVC 是产物 RWX PVC 名（Job 渲染挂 /workspace/output）。
	StoragePVC string
	// ServiceAccount 为空则不渲染（runner 不调 K8s API）。
	ServiceAccount string
	// ClusterName 写进 executor_ref.cluster（默认 cluster-01）。
	ClusterName string
	// MaxGlobalConcurrency 是全局并发上限（AG_CONCURRENCY_MAX）。
	MaxGlobalConcurrency int
	// AttemptMax 是单 Task attempt 上限（AG_ATTEMPT_MAX，默认 3）。
	AttemptMax int
	// DispatchInterval / WatchdogInterval / ReconcileInterval 是各循环节拍。
	DispatchInterval  time.Duration
	WatchdogInterval  time.Duration
	ReconcileInterval time.Duration
	// MaxCandidates 是单轮候选上限（C-4.2）。
	MaxCandidates int
	// GCEnabled 是 Job/裸 Pod 回收开关（config.JobGCEnabled / AG_JOB_GC_ENABLED 投影）。
	// 关掉时维护 tick 只跑 clean 兜底对账扫描。
	GCEnabled bool
	// GCInterval 是维护 tick（GC + clean 兜底对账）的周期（默认 5m，DefaultGCInterval）。
	GCInterval time.Duration
	// ArtifactMaxBytes 是单 Task 产物配额（config.ArtifactMaxBytes / AG_ARTIFACT_MAX_BYTES；<= 0 不限制）。
	// 超限的 Runner 以 ARTIFACT_QUOTA_EXCEEDED 落终态（execution.md §12.7）。
	ArtifactMaxBytes int64
	// QuotaScanInterval 是执行期配额扫描周期（默认 60s，DefaultQuotaScanInterval）。
	QuotaScanInterval time.Duration
	// RetentionDays 是产物保留期（config.RetentionDays / AG_RETENTION_DAYS；<= 0 不清理）。
	RetentionDays int
	// DeploySampleInterval 是 deploy-state.json 采样周期（默认 5s，DefaultDeploySampleInterval；
	// 仅在有 RUNNING 的 service-deploy 时才产生实际归档动作，§9.2）。
	DeploySampleInterval time.Duration
	// CancelSettleTimeout 是取消收口的兜底窗口（默认 2m，DefaultCancelSettleTimeout）：
	// 进入 cancelling 起超过这么久仍未收口，就不再等在执行的 clean。
	CancelSettleTimeout time.Duration
	// LogSegmentMaxBytes 是部署 POD 日志的单文件滚段阈值（§7.2：200MiB 默认，
	// config.AG_LOG_SEGMENT_MAX_BYTES 投影；collector 关闭时无效果）。
	LogSegmentMaxBytes int64
	// GCTick 是一轮 Job/Pod 回收。cmd 装配时绑到 executor.CollectGarbage（GCOptions 由
	// 装配层构造：RunnerRunStates 查 store、OnStaleRunning 回 MarkStaleRunnerTimeout）；
	// 编排层不 import executor，保持依赖方向。nil = 不跑 GC。
	GCTick func(ctx context.Context) error
	// SharedMountsFn 是 D-65 的运行时来源：每次渲染读"启用中的挂载点"（store 提供）。
	// 为 nil 时退回 SharedMounts（静态配置，测试/未接线场景）。
	SharedMountsFn func(ctx context.Context) ([]domain.SharedMountSpec, error)
	// SharedMounts 是 SharedMountsFn 未接线时的回落（AG_SHARED_MOUNTS 种子）。
	SharedMounts []domain.SharedMountSpec
	// SharedMountsDisabledProfiles 是关闭统一挂载的 Profile 名集合（D-63 ③）。
	SharedMountsDisabledProfiles map[string]bool
	// RunnerTimeoutMax 是 runner 超时上限（AG_RUNNER_TIMEOUT_MAX 投影，默认 30d）。
	// 只用于 RUNNER_TIMEOUT 的 Failure.detail.platform_max_seconds（#160：让用户看到
	// 「到点的时限」与「平台上界」两个数，分清是自己设的还是平台默认的）。
	RunnerTimeoutMax time.Duration
	// DeployTimeout 是**部署总窗口**（AG_DEPLOY_TIMEOUT 投影，默认 72h，K-6）：
	// role=deploy 的执行记录到期时限、deploy Job 的 activeDeadlineSeconds 与注入 runner 的
	// AG_DEPLOY_TIMEOUT 都取它——deploy 行的 timeout_seconds 受列 CHECK 限制只能 ≤24h，
	// 部署窗口不占本列（03 §4.2）。≤0 时退回该行冻结的 timeout_seconds（兼容未接线的装配）。
	DeployTimeout time.Duration
}

func (c Config) withDefaults() Config {
	if c.RunnerTimeoutMax <= 0 {
		c.RunnerTimeoutMax = 30 * 24 * time.Hour
	}
	if c.Namespace == "" {
		c.Namespace = "argus"
	}
	if c.ClusterName == "" {
		c.ClusterName = "cluster-01"
	}
	if c.MaxGlobalConcurrency <= 0 {
		c.MaxGlobalConcurrency = 20
	}
	if c.AttemptMax <= 0 {
		c.AttemptMax = 3
	}
	if c.DispatchInterval <= 0 {
		c.DispatchInterval = DefaultDispatchInterval
	}
	if c.WatchdogInterval <= 0 {
		c.WatchdogInterval = DefaultWatchdogInterval
	}
	if c.ReconcileInterval <= 0 {
		c.ReconcileInterval = DefaultReconcileInterval
	}
	if c.GCInterval <= 0 {
		c.GCInterval = DefaultGCInterval
	}
	if c.QuotaScanInterval <= 0 {
		c.QuotaScanInterval = DefaultQuotaScanInterval
	}
	if c.DeploySampleInterval <= 0 {
		c.DeploySampleInterval = DefaultDeploySampleInterval
	}
	if c.CancelSettleTimeout <= 0 {
		c.CancelSettleTimeout = DefaultCancelSettleTimeout
	}
	if c.LogSegmentMaxBytes <= 0 {
		c.LogSegmentMaxBytes = logcollect.DefaultSegmentMaxBytes
	}
	if c.MaxCandidates <= 0 {
		c.MaxCandidates = DefaultMaxCandidates
	}
	return c
}

// Options 是 Scheduler 的构造输入（cmd/argusd 装配用）。
type Options struct {
	// Store 是控制面内核（唯一写库入口，C-1）。
	Store *store.Store
	// Machines 是两个状态机门面（store.NewMachines 装配）。
	Machines *store.Machines
	// Executor 是执行层（K8s Job）。S2 波次改造中：按 ports.Executor 冻结接口编程。
	Executor ports.Executor
	// Validator 是 runner 产物校验器（report.Validator：D-74 三选一 + exports 词法）。
	Validator ports.ResultValidator
	// PodLogs 是部署 POD 日志采集的数据源（executor 实现 ports.PodLogSource，D-59/§7.2）。
	// 可选：nil 或 StorageRoot 为空时采集关闭（不影响主流程）。
	PodLogs ports.PodLogSource
	Config  Config
	Logf    func(format string, args ...any)
	// Clock 是业务时间来源（05 §6.5）。为空时用 domain.SystemClock。
	Clock domain.Clock
	// OnCleanupFailed 可选：每发一次 cleanup_failed 事件回调一次（/metrics 的
	// argus_cleanup_failures_total 以此计数，不扫库表）。为空时不回调。
	OnCleanupFailed func()
}

// Scheduler 是线性管道推进器：BeginPipeline → Queue(seq=1) → Claim → Submit →
// Watch → 收割/终态推进（store.FinishRunnerRun）→ … → clean finally → Task 终态。
type Scheduler struct {
	st        *store.Store
	mach      *store.Machines
	exec      ports.Executor
	validator ports.ResultValidator
	collector *logcollect.Manager
	cfg       Config
	logf      func(format string, args ...any)
	clock     domain.Clock
	// onCleanupFailed 来自 Options.OnCleanupFailed（可为 nil）。
	onCleanupFailed func()
	// candCursor 是候选轮换位置（见 DispatchOnce）；进程内状态，重启后从最早的提交重新开始。
	candCursor *store.CandidateCursor

	mu      sync.Mutex
	watches map[string]context.CancelFunc // job_id -> cancel
	wg      sync.WaitGroup
	// logWG 跟踪后台日志落盘，供关闭/测试等待（不阻塞状态推进）。
	logWG sync.WaitGroup
	// runnerLogs tracks per-Job runtime log followers (#417): live stdout is
	// written to logs/stdout.log from Job start, not only at JobFinished.
	logMu      sync.Mutex
	runnerLogs map[string]*runnerLogFollower
}

// New 构造 Scheduler。Store / Machines / Executor 必填。
func New(opts Options) (*Scheduler, error) {
	if opts.Store == nil {
		return nil, errors.New("orchestrator: Store is required")
	}
	if opts.Machines == nil {
		return nil, errors.New("orchestrator: Machines is required")
	}
	if opts.Executor == nil {
		return nil, errors.New("orchestrator: Executor is required")
	}
	logf := opts.Logf
	if logf == nil {
		logf = func(string, ...any) {}
	}
	clock := opts.Clock
	if clock == nil {
		clock = domain.SystemClock
	}
	cfg := opts.Config.withDefaults()
	// 部署 POD 日志采集（§7.2 M1）：controller 内嵌，没挂存储 / 没有集群客户端时关闭。
	var collector *logcollect.Manager
	if opts.PodLogs != nil && cfg.StorageRoot != "" {
		collector = logcollect.New(logcollect.Options{
			Source:          opts.PodLogs,
			StorageRoot:     cfg.StorageRoot,
			SegmentMaxBytes: cfg.LogSegmentMaxBytes,
			Logf:            logf,
		})
	}
	return &Scheduler{
		st:        opts.Store,
		mach:      opts.Machines,
		exec:      opts.Executor,
		validator: opts.Validator,
		collector: collector,
		cfg:       cfg,
		logf:      logf,
		clock:     clock,

		onCleanupFailed: opts.OnCleanupFailed,

		watches:    make(map[string]context.CancelFunc),
		runnerLogs: make(map[string]*runnerLogFollower),
	}, nil
}

// Config 返回生效配置（健康检查与测试用）。
func (s *Scheduler) Config() Config { return s.cfg }

// now 返回业务时间（UTC）。编排层不直调 time.Now()。
func (s *Scheduler) now() time.Time { return s.clock.Now() }

// Run 启动主循环，直到 ctx 取消。
func (s *Scheduler) Run(ctx context.Context) error {
	dispatch := time.NewTicker(s.cfg.DispatchInterval)
	defer dispatch.Stop()
	watchdog := time.NewTicker(s.cfg.WatchdogInterval)
	defer watchdog.Stop()
	reconcile := time.NewTicker(s.cfg.ReconcileInterval)
	defer reconcile.Stop()
	maintenance := time.NewTicker(s.cfg.GCInterval)
	defer maintenance.Stop()
	deploySample := time.NewTicker(s.cfg.DeploySampleInterval)
	defer deploySample.Stop()
	quotaScan := time.NewTicker(s.cfg.QuotaScanInterval)
	defer quotaScan.Stop()
	// 保留期清理每日固定整点跑一次（web-and-delivery §11：cron 0 3 * * *）。
	retention := time.NewTimer(time.Until(nextRetentionSweep(s.now())))
	defer retention.Stop()

	s.logf("orchestrator: scheduler started (ns=%s, concurrency=%d, attempt_max=%d, gc=%v interval=%s)",
		s.cfg.Namespace, s.cfg.MaxGlobalConcurrency, s.cfg.AttemptMax, s.cfg.GCEnabled && s.cfg.GCTick != nil, s.cfg.GCInterval)

	// 启动即推进一轮：重启后把 queued Task 与 cancel_requested 的 runner 接上（C-3.5）。
	if err := s.AdvanceOnce(ctx); err != nil {
		s.logf("orchestrator: startup advance: %v", err)
	}
	// 启动即做一轮维护：重启后立刻回收孤儿/终态残留 Job（execution §6.3）。
	s.MaintenanceOnce(ctx)
	// 启动即恢复采集：未终态的部署 Task 重开采集会话。只靠对账节拍（默认 30s）太晚——重启后
	// 几秒内 clean 就跑完的取消路径会整段漏采，日志最后停在上个进程留下的 shutting down 标记。
	s.reconcileCollectors(ctx)

	for {
		select {
		case <-ctx.Done():
			s.stopWatches()
			s.stopRunnerLogFollowers()
			s.wg.Wait()
			if s.collector != nil {
				s.collector.StopAll("argusd shutting down")
				s.collector.Wait()
			}
			return ctx.Err()
		case <-dispatch.C:
			if err := s.DispatchOnce(ctx); err != nil {
				s.logf("orchestrator: dispatch: %v", err)
			}
		case <-watchdog.C:
			if err := s.WatchdogOnce(ctx); err != nil {
				s.logf("orchestrator: watchdog: %v", err)
			}
		case <-deploySample.C:
			s.archiveDeployStates(ctx)
		case <-reconcile.C:
			if err := s.ReconcileOnce(ctx); err != nil {
				s.logf("orchestrator: reconcile: %v", err)
			}
		case <-maintenance.C:
			s.MaintenanceOnce(ctx)
		case <-quotaScan.C:
			s.enforceArtifactQuota(ctx)
		case <-retention.C:
			s.sweepRetention(ctx)
			retention.Reset(time.Until(nextRetentionSweep(s.now())))
		}
	}
}

// MaintenanceOnce 是低频维护 tick（默认 5m，与 GC 同节奏）：
//   - Job/裸 Pod 回收（S2 的 CollectGarbage 在此接回；失败只记日志不中断）；
//   - clean 兜底对账扫描（§9.3 兜底的 MVP 形态）。
func (s *Scheduler) MaintenanceOnce(ctx context.Context) {
	if s.cfg.GCEnabled && s.cfg.GCTick != nil {
		if err := s.cfg.GCTick(ctx); err != nil {
			s.logf("orchestrator: WARN gc tick: %v", err)
		}
	}
	s.scanCleanupRequired(ctx)
}

// scanCleanupRequired 是 §9.3 兜底的 MVP 形态：周期扫描「Task 已终态 + tasks.deploy
// 非空 + 该 attempt 无 succeeded 的 clean 记录」的行（store.Tasks.ListCleanupRequired），
// 每个命中行写一条事件并打结构化日志。
//
// 事件类型选型：复用 state_changed（domain.EventTaskStateChanged）+ payload.reason =
// cleanup_required，不新增事件类型——事件类型集合是 SSE 时间线/前端的既有契约，
// 扩集合要动 domain/machine.go（本波次不动 domain）；语义靠 payload.reason 承载。
// **不自动重放**（§14.2 P1）：重放只走 POST /tasks/{id}/clean。
func (s *Scheduler) scanCleanupRequired(ctx context.Context) {
	rows, err := s.st.Tasks.ListCleanupRequired(ctx, nil, cleanupScanLimit)
	if err != nil {
		s.logf("orchestrator: WARN cleanup reconcile scan: %v", err)
		return
	}
	for _, row := range rows {
		if _, err := s.st.EmitTaskEvent(ctx, row.TaskID, domain.EventTaskStateChanged, map[string]any{
			"reason":     "cleanup_required",
			"attempt_no": row.AttemptNo,
			"release":    row.DeployRelease,
			"detail":     "Task 已终态但该 attempt 没有 succeeded 的 clean 记录（deploy 泄漏候选）；确认后走 POST /tasks/{id}/clean 重放",
		}, "system:orchestrator"); err != nil {
			s.logf("orchestrator: WARN cleanup_required event %s: %v", row.TaskID, err)
			continue
		}
		s.logf("orchestrator: WARN cleanup_required: task %s attempt %d (release=%q) 缺少 succeeded 的 clean 记录；不自动重放，走 POST /tasks/%s/clean",
			row.TaskID, row.AttemptNo, row.DeployRelease, row.TaskID)
	}
}

// AdvanceOnce 是一轮"任务级推进"（调度器与对账共用）：
//
//  0. submitted Task → queued（提交后 enqueue 失败 / 进程在两步之间崩溃的恢复，R1）；
//  1. queued Task → running（BeginPipeline）并置第一个 pending runner 为 queued（C-5.4 初始）；
//  2. 执行"已请求取消"的 runner（删 Job → 落 canceled，C-6.1 第 2 步）；
//  3. cancelling Task 的收口（settleCancel：推进 clean / 落 canceled，C-6.1 第 4 步）；
//  4. 终态 Task 下遗留的 pending clean 重放行入队（之后由 DispatchOnce 的常规候选接管）。
func (s *Scheduler) AdvanceOnce(ctx context.Context) error {
	s.enqueueSubmitted(ctx)
	tasks, _, err := s.st.Tasks.List(ctx, nil, store.TaskFilter{
		Statuses: []string{string(domain.TaskQueued)},
		Limit:    s.cfg.MaxCandidates,
		// 最早提交优先：与候选查询同口径（默认列表是最新优先，会让新任务插队）。
		OldestFirst: true,
	})
	if err != nil {
		return fmt.Errorf("orchestrator: list queued tasks: %w", err)
	}
	for i := range tasks {
		if err := s.beginTask(ctx, &tasks[i]); err != nil {
			s.logf("orchestrator: begin task %s: %v", tasks[i].ID, err)
		}
	}
	// 先执行"已请求取消"的 runner，再收口 cancelling 的 Task：收口会按"还有没有可推进的
	// runner"决定是否直接落 canceled，Job 的删除必须先于这一步发生。
	s.cancelRequestedRunners(ctx)
	if err := s.settleCancelling(ctx); err != nil {
		s.logf("orchestrator: settle cancelling: %v", err)
	}
	s.queuePendingReplays(ctx)
	return nil
}

// queuePendingReplays 把终态 Task 下仍是 pending 的 clean 重放行接进调度队列。重放行的插入与
// 入队现在同一事务，正常不会出现这种行；这里收口的是旧版本留下的（入队失败后残留的）
// pending 行——不收口它们会永远挂着，且让后续重放请求都判成"进行中"（2026-12 审计 P1-04）。
func (s *Scheduler) queuePendingReplays(ctx context.Context) {
	keys, err := s.st.RunnerRuns.PendingReplays(ctx, nil, s.cfg.MaxCandidates)
	if err != nil {
		s.logf("orchestrator: list pending clean replays: %v", err)
		return
	}
	for _, k := range keys {
		if _, err := s.mach.Runners.Queue(ctx, k); err != nil {
			if !errors.Is(err, domain.ErrConflict) && !errors.Is(err, domain.ErrPrecondition) {
				s.logf("orchestrator: queue pending clean replay %s: %v", k.ID(), err)
			}
			continue
		}
		s.logf("orchestrator: queued pending clean replay %s", k.ID())
	}
}

// enqueueSubmitted 把仍停在 submitted 的 Task 补推到 queued（R1）。提交接口在落库后立即
// enqueue，失败时"由对账恢复"——此前对账只扫 queued，这类 Task 会永远停在 submitted
// （2026-12 审计 P2-03）。CAS 幂等：已被别处推进的行按冲突忽略。
func (s *Scheduler) enqueueSubmitted(ctx context.Context) {
	tasks, _, err := s.st.Tasks.List(ctx, nil, store.TaskFilter{
		Statuses:    []string{string(domain.TaskSubmitted)},
		Limit:       s.cfg.MaxCandidates,
		OldestFirst: true,
	})
	if err != nil {
		s.logf("orchestrator: WARN list submitted tasks: %v", err)
		return
	}
	for i := range tasks {
		if _, err := s.mach.Tasks.Enqueue(ctx, tasks[i].ID, "system:orchestrator"); err != nil {
			if !errors.Is(err, domain.ErrConflict) && !errors.Is(err, domain.ErrPrecondition) {
				s.logf("orchestrator: WARN enqueue submitted task %s: %v", tasks[i].ID, err)
			}
			continue
		}
		s.logf("orchestrator: recovered submitted task %s → queued", tasks[i].ID)
	}
}

// cancelRequestedRunners 停掉 cancelling 的 Task 下仍在执行的**非 clean** runner：删 Job 并把执行
// 记录落 canceled（C-6.1 第 2 步）。clean 不在其中——它负责回收服务，只能等它跑完。
//
// POST /tasks/{id}/cancel 只落取消意图（Task → cancelling + runner.cancel_requested），真正停掉
// Job 的是这里。之前没有这一步：进行中的 Job 从不被删除，会一直跑到自己结束（现网表现为
// "取消后 deploy Job 仍挂着、最后落成 failed 而不是 canceled"）。放在每轮推进里，API 与
// controller 分开部署、或落意图后进程重启，都能在下一次推进时接上。
func (s *Scheduler) cancelRequestedRunners(ctx context.Context) {
	runs, err := s.st.RunnerRuns.CancelPendingRuns(ctx, nil, s.cfg.MaxCandidates)
	if err != nil {
		s.logf("orchestrator: WARN list cancel-requested runners: %v", err)
		return
	}
	for i := range runs {
		s.cancelActiveRunner(ctx, runs[i].Key())
	}
}

// beginTask 处理 queued 的 Task：queued → running，随后把当前 attempt 的第一个
// pending runner 置 queued（管道入口，C-5.4"初始 seq=1 置 queued"）。
func (s *Scheduler) beginTask(ctx context.Context, t *store.Task) error {
	if _, err := s.mach.Tasks.BeginPipeline(ctx, t.ID, "system:orchestrator"); err != nil {
		// 并发竞争：另一实例先推进了。幂等忽略。
		if errors.Is(err, domain.ErrConflict) || errors.Is(err, domain.ErrPrecondition) {
			return nil
		}
		return err
	}
	runs, err := s.st.RunnerRuns.ListByAttempt(ctx, nil, t.ID, t.CurrentAttempt)
	if err != nil {
		return err
	}
	return s.queueFirstPending(ctx, t.ID, t.CurrentAttempt, runs)
}

// queueFirstPending 把当前 attempt 的第一个 pending runner 置 queued（串行管道入口）。
func (s *Scheduler) queueFirstPending(ctx context.Context, taskID string, attemptNo int, runs []store.RunnerRun) error {
	for _, rr := range runs {
		if rr.Status != string(domain.RunnerPending) {
			continue
		}
		k := rr.Key()
		if _, err := s.mach.Runners.Queue(ctx, k); err != nil {
			if errors.Is(err, domain.ErrConflict) || errors.Is(err, domain.ErrPrecondition) {
				continue
			}
			return err
		}
		s.logf("orchestrator: task %s attempt %d runner seq=%d (%s) queued", taskID, attemptNo, rr.Seq, rr.Name)
		return nil
	}
	return nil
}

// DispatchOnce 是一轮调度（C-4.1）：取候选 → Claim（permit/槽位/建 Job 句柄落库）→
// 渲染 JobSpec → executor.Submit → Start → Watch。
func (s *Scheduler) DispatchOnce(ctx context.Context) error {
	if err := s.AdvanceOnce(ctx); err != nil {
		s.logf("orchestrator: advance: %v", err)
	}
	cands, err := s.st.RunnerRuns.Candidates(ctx, nil, s.cfg.MaxCandidates, s.candCursor)
	if err != nil {
		return fmt.Errorf("orchestrator: candidates: %w", err)
	}
	for _, cand := range cands {
		k := domain.RunnerKey{TaskID: cand.TaskID, AttemptNo: cand.AttemptNo, Seq: cand.Seq}
		if err := s.dispatchOne(ctx, k, cand); err != nil {
			s.logf("orchestrator: dispatch %s: %v", k.ID(), err)
		}
	}
	// 公平轮换：下一轮从本轮最后一条之后继续（ Candidates 扫到末尾会自动从头补齐）。
	// 没有这一步时，前 MaxCandidates 条若都在等同一个独占端点，后面的候选永远轮不到（P2-05）。
	if len(cands) > 0 {
		last := cands[len(cands)-1]
		s.candCursor = &store.CandidateCursor{SubmittedAt: last.SubmittedAt, TaskID: last.TaskID, Seq: last.Seq}
	}
	return nil
}

// dispatchOne 调度单个候选（C-4.2：Claim 是原子入口，抢不到是正常结果）。
func (s *Scheduler) dispatchOne(ctx context.Context, k domain.RunnerKey, cand store.Candidate) error {
	rr, err := s.st.RunnerRuns.Get(ctx, nil, k)
	if err != nil {
		return err
	}
	if rr.Status != string(domain.RunnerQueued) {
		return nil // 被并发推走 / 已取消：跳过
	}
	endpointKey := ""
	if cand.EndpointKey != nil {
		endpointKey = *cand.EndpointKey
	}
	jobID := rr.JobID
	ref, _ := json.Marshal(map[string]string{
		"cluster":   s.cfg.ClusterName,
		"namespace": s.cfg.Namespace,
		"job":       jobID,
	})
	claimed, ok, reason, err := s.st.ClaimForExecution(ctx, store.ClaimRequest{
		Key:          k,
		EndpointKey:  endpointKey,
		Exclusive:    cand.EndpointExclusive,
		GlobalLimit:  s.cfg.MaxGlobalConcurrency,
		JobID:        jobID,
		JobNamespace: s.cfg.Namespace,
		ExecutorRef:  ref,
	})
	if err != nil {
		return err
	}
	if !ok {
		// 抢不到是**正常结果**（C-4.7）：写回 waiting_reason 后下轮重试。
		if reason != "" {
			if werr := s.st.RunnerRuns.SetWaitingReason(ctx, nil, k, reason); werr != nil {
				return werr
			}
		}
		return nil
	}
	jobID = claimed.JobName
	return s.launchClaimed(ctx, k, rr, jobID)
}

// launchClaimed 把已 Claim（preparing）的执行记录推向物理执行：
// 渲染 JobSpec → Submit → Start → Watch。泄漏重放与常规调度共用本入口。
func (s *Scheduler) launchClaimed(ctx context.Context, k domain.RunnerKey, rr *store.RunnerRun, jobID string) error {
	spec, err := s.buildJobSpec(ctx, rr, jobID)
	if err != nil {
		// 渲染失败是平台侧不可恢复错误：runner 直接 failed 并推进管道（含 clean finally）。
		return s.finishFailed(ctx, k, domain.NewFailure(domain.CodeInternalError,
			fmt.Sprintf("渲染 Job 失败: %v", err), map[string]any{"runner_seq": k.Seq}), nil)
	}
	// 目录预创建（§6.8 约束 3）：output/input 的 subPath 目录必须**先于 Job 存在**——
	// kubelet 在 hostPath(drvfs) PV 上现建 subPath 会悬挂（实测 kind/Windows），
	// input 侧由 persistInputs 连带创建，output 侧没有天然写者，必须这里建。
	for _, dir := range []string{spec.OutputDir, spec.InputDir} {
		if dir == "" {
			continue
		}
		if merr := os.MkdirAll(dir, 0o770); merr != nil {
			return s.finishFailed(ctx, k, domain.NewFailure(domain.CodeInternalError,
				fmt.Sprintf("预创建 runner 目录失败: %v", merr), map[string]any{"runner_seq": k.Seq}), nil)
		}
	}
	handle, err := s.exec.Submit(ctx, spec)
	if err != nil {
		return s.finishFailed(ctx, k, domain.NewFailure(domain.CodeExecutorUnavailable,
			fmt.Sprintf("创建 Job 失败: %v", err), map[string]any{"runner_seq": k.Seq}), nil)
	}
	// Job 已创建：preparing → running（started_at 落库；C-3.1）。
	if _, err := s.mach.Runners.Start(ctx, k); err != nil {
		if !errors.Is(err, domain.ErrConflict) && !errors.Is(err, domain.ErrPrecondition) {
			return err
		}
	}
	s.startWatch(ctx, k, handle)
	s.startRunnerLogFollower(ctx, k, handle, artifactpath.NameForLayout(rr.AttemptNo, rr.InputRef, rr.Name))
	// deploy runner 启动即补采早期状态（queued 窗口只有一次轮询周期，5s 采样可能错过）：
	// 启动后 1.5s / 3.5s 各归档一次（文件未写出时为 no-op）。
	if rr.Role == domain.RoleDeploy {
		// 部署 POD 日志采集（§7.2）：deploy 行 Job 启动即起会话；
		// 会话自等 deploy-state.json 的 namespace/label_selector 出现再发现 Pod。
		// 日志目录跟随本行的产物目录（可读布局 runners/<deploy_runner>/logs/）。
		s.ensureDeployCollector(k.TaskID, k.AttemptNo, k.Seq,
			artifactpath.NameForLayout(rr.AttemptNo, rr.InputRef, rr.Name))
		go func() {
			for _, d := range []time.Duration{1500 * time.Millisecond, 3500 * time.Millisecond} {
				select {
				case <-ctx.Done():
					return
				case <-time.After(d):
				}
				s.archiveOneDeployState(ctx, rr)
			}
		}()
	}
	s.logf("orchestrator: task %s attempt %d runner seq=%d (%s) submitted as job %s",
		k.TaskID, k.AttemptNo, k.Seq, rr.Name, handle.JobName)
	return nil
}

// startWatch 起一个 goroutine 观测 Job，终态回调 JobFinished（execution §4）。
func (s *Scheduler) startWatch(parent context.Context, k domain.RunnerKey, h ports.JobHandle) {
	ctx, cancel := context.WithCancel(parent)
	s.mu.Lock()
	if prev, ok := s.watches[h.JobName]; ok {
		prev()
	}
	s.watches[h.JobName] = cancel
	s.mu.Unlock()

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer func() {
			s.mu.Lock()
			delete(s.watches, h.JobName)
			s.mu.Unlock()
			cancel()
		}()
		if err := s.exec.Watch(ctx, h, s); err != nil && !errors.Is(err, context.Canceled) {
			s.logf("orchestrator: watch %s: %v", h.JobName, err)
		}
	}()
}

func (s *Scheduler) stopWatches() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, cancel := range s.watches {
		cancel()
	}
	s.watches = make(map[string]context.CancelFunc)
}

// Clean replay 的 409 原因（openapi replayTaskClean.detail.reason）。
const (
	ReplayReasonNoDeploy             = "no_deploy"
	ReplayReasonCleanAlreadyVerified = "clean_already_verified"
	ReplayReasonTaskRunning          = "task_running"
	ReplayReasonReplayInProgress     = "clean_replay_in_progress"
	// ReplayReasonNothingToClean 的拒绝原因：该 attempt 没有 clean 角色的执行记录
	// ——即 deploy runner 未声明 clean_runner（如 existing-deploy 只做已有服务登记，
	// 没有任何平台可拆除对象），clean 不注入，重放也无从谈起（§9.1）。
	ReplayReasonNothingToClean = "nothing_to_clean"
)

func (e *ErrCleanReplayConflict) Error() string {
	return "orchestrator: clean replay conflict: " + e.Reason
}
