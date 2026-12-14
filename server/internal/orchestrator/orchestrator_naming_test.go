package orchestrator

// issue #310 跟进：runner Job 名的两处派生（store.JobNameWithUser 与 executor.NamingWithUser）
// 必须逐字一致——DB 的 job_id / executor_ref、GC 按名反查、watch 的 Get 都依赖同一字符串。
// 本测试是两侧的"对账"（store 与 executor 互不 import，只能在这里对）。
import (
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/executor"
	"github.com/ucm-system/testplane/server/internal/store"
)

func TestJobNameParityStoreVsExecutor(t *testing.T) {
	k := domain.RunnerKey{TaskID: "T-20261214-HJX9", AttemptNo: 1, Seq: 3}
	cases := []string{"", "user:u1234567", "user:U_1.x", "user:" + strings.Repeat("w", 40)}
	for _, sub := range cases {
		storeName := store.JobNameWithUser(k, sub)
		execName := executor.Naming(strings.ToLower(k.TaskID), k.AttemptNo, k.Seq, sub)
		if storeName != execName {
			t.Errorf("submittedBy=%q 两侧不一致: store=%q executor=%q", sub, storeName, execName)
		}
		if len(execName) > 63 {
			t.Errorf("submittedBy=%q 名字超 63: %q", sub, execName)
		}
	}
	// 空提交者 → 旧格式（与既有 Job 兼容）。
	if got := store.JobNameWithUser(k, ""); got != "argus-t-20261214-hjx9-1-3" {
		t.Errorf("空提交者应保持旧格式: %q", got)
	}
	// 带片段：argus-<片段>-<task>-<att>-<seq>（片段在任务号前面，肉眼按工号聚集）。
	if got := store.JobNameWithUser(k, "user:u1234567"); got != "argus-u1234567-t-20261214-hjx9-1-3" {
		t.Errorf("带片段命名 = %q", got)
	}
}
