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
	// (email, 工号) 组合：邮箱 slug 优先、缺失回落工号片段、两者皆空旧格式（issue #334）。
	cases := [][2]string{
		{"", ""},              // 旧格式
		{"", "user:u1234567"}, // 无邮箱 → 工号片段
		{"zhangsan@corp.example", "user:u1234567"}, // slug 优先
		{"Zhang_San.x@corp.example", ""},           // slug 压字符集
	}
	for _, c := range cases {
		storeName := store.JobNameWithUser(k, c[0], c[1])
		frag := domain.RunnerNameFragment(c[0], c[1])
		execName := executor.Naming(strings.ToLower(k.TaskID), k.AttemptNo, k.Seq, frag)
		if storeName != execName {
			t.Errorf("email=%q by=%q 两侧不一致: store=%q executor=%q", c[0], c[1], storeName, execName)
		}
		if len(execName) > 63 {
			t.Errorf("email=%q 名字超 63: %q", c[0], execName)
		}
	}
	// 双空 → 旧格式（与既有 Job 兼容）。
	if got := store.JobNameWithUser(k, "", ""); got != "argus-t-20261214-hjx9-1-3" {
		t.Errorf("空提交者应保持旧格式: %q", got)
	}
	// 邮箱 slug 在任务号前面：argus-<slug>-<task>-<att>-<seq>（issue #334 验收第 1 条）。
	if got := store.JobNameWithUser(k, "zhangsan@corp.example", "user:u1234567"); got != "argus-zhangsan-t-20261214-hjx9-1-3" {
		t.Errorf("带 slug 命名 = %q", got)
	}
}
