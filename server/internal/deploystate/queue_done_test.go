package deploystate

import "testing"

// issue #394：deploy-state 的可选 queue_done_at（排队完成后的就绪等待计时锚点）
// 必须被 Parse 接受并投影，坏时间戳拒绝；旧快照缺省不受影响。
func TestQueueDoneAtParseValidateProject(t *testing.T) {
	const ts = "2026-12-17T12:00:00Z"
	s, err := Parse([]byte(`{"phase":"deploying","genet_status":"deployed","queue_done_at":"` + ts + `"}`))
	if err != nil {
		t.Fatalf("Parse with queue_done_at: %v", err)
	}
	if s.QueueDoneAt != ts {
		t.Fatalf("QueueDoneAt = %q, want %q", s.QueueDoneAt, ts)
	}
	doc := s.Project("")
	if doc.QueueDoneAt != ts {
		t.Fatalf("projected QueueDoneAt = %q, want %q", doc.QueueDoneAt, ts)
	}

	old, err := Parse([]byte(`{"phase":"ready"}`))
	if err != nil {
		t.Fatalf("old snapshot without queue_done_at must parse: %v", err)
	}
	if old.QueueDoneAt != "" {
		t.Fatalf("old snapshot QueueDoneAt = %q, want empty", old.QueueDoneAt)
	}

	for _, bad := range []string{
		`{"phase":"deploying","queue_done_at":"yesterday"}`,
		`{"phase":"deploying","queue_done_at":"2026-12-17T12:00:00Z\n"}`,
	} {
		if _, err := Parse([]byte(bad)); err == nil {
			t.Fatalf("Parse accepted invalid queue_done_at: %s", bad)
		}
	}
}
