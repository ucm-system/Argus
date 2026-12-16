package deploystate

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/domain"
)

const fullQueueState = `{
  "phase": "queued",
  "release_name": "arg-9f3a1c2b7d40",
  "namespace": "genet-ns-01",
  "queue": {
    "phase": "Inqueue",
    "pending": 3,
    "inqueue": 1,
    "running": 2,
    "position": 3,
    "status": "queued",
    "name": "genet-exclusive",
    "pool_type": "exclusive",
    "waiting_seconds": 42,
    "total_queued": 5,
    "block_reason": "insufficient resources",
    "pod_group_name": "arg-9f3a1c2b7d40-engine-pg-0",
    "conditions": [
      {"type": "Unschedulable", "status": "True", "reason": "InsufficientResources", "message": "not enough accelerators"}
    ],
    "observed_at": "2026-12-16T10:00:00Z",
    "source": "genet:/api/open/queue+services"
  }
}`

// TestQueueTaskItemParseAndProject 验证任务级队列字段（含真实位次）被 Parse 接受并完整投影。
func TestQueueTaskItemParseAndProject(t *testing.T) {
	s, err := Parse([]byte(fullQueueState))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	q := s.Queue
	if q == nil {
		t.Fatal("queue must be parsed")
	}
	if q.Phase != "Inqueue" || q.Status != "queued" || q.Name != "genet-exclusive" || q.PoolType != "exclusive" {
		t.Errorf("queue strings = phase:%q status:%q name:%q pool:%q", q.Phase, q.Status, q.Name, q.PoolType)
	}
	if q.Position == nil || *q.Position != 3 {
		t.Errorf("queue.position = %v, want 3 (必须透传真实位次)", q.Position)
	}
	if q.Pending != 3 || q.Inqueue != 1 || q.Running != 2 {
		t.Errorf("queue counts = %d/%d/%d, want 3/1/2", q.Pending, q.Inqueue, q.Running)
	}
	if q.WaitingSeconds == nil || *q.WaitingSeconds != 42 {
		t.Errorf("queue.waiting_seconds = %v, want 42", q.WaitingSeconds)
	}
	if q.TotalQueued == nil || *q.TotalQueued != 5 {
		t.Errorf("queue.total_queued = %v, want 5", q.TotalQueued)
	}
	if q.BlockReason != "insufficient resources" || q.PodGroupName != "arg-9f3a1c2b7d40-engine-pg-0" {
		t.Errorf("queue block/podgroup = %q / %q", q.BlockReason, q.PodGroupName)
	}
	if len(q.Conditions) != 1 {
		t.Fatalf("queue.conditions len = %d, want 1", len(q.Conditions))
	}
	c := q.Conditions[0]
	if c.Type != "Unschedulable" || c.Status != "True" || c.Reason != "InsufficientResources" || c.Message != "not enough accelerators" {
		t.Errorf("condition = %+v", c)
	}
	if q.ObservedAt != "2026-12-16T10:00:00Z" || q.Source != "genet:/api/open/queue+services" {
		t.Errorf("queue observed_at/source = %q / %q", q.ObservedAt, q.Source)
	}

	doc := s.Project("attempts/1/deploy-state.json")
	if doc.Queue == nil {
		t.Fatal("queue must be projected")
	}
	dq := doc.Queue
	if dq.Position == nil || *dq.Position != 3 {
		t.Errorf("projected queue.position = %v, want 3（不再强制清 null）", dq.Position)
	}
	if dq.Status != "queued" || dq.Name != "genet-exclusive" || dq.PoolType != "exclusive" {
		t.Errorf("projected queue strings = %+v", dq)
	}
	if dq.WaitingSeconds == nil || *dq.WaitingSeconds != 42 {
		t.Errorf("projected waiting_seconds = %v", dq.WaitingSeconds)
	}
	if dq.TotalQueued == nil || *dq.TotalQueued != 5 {
		t.Errorf("projected total_queued = %v", dq.TotalQueued)
	}
	if dq.BlockReason != q.BlockReason || dq.PodGroupName != q.PodGroupName {
		t.Errorf("projected block/podgroup = %q / %q", dq.BlockReason, dq.PodGroupName)
	}
	if len(dq.Conditions) != 1 || dq.Conditions[0].Message != "not enough accelerators" {
		t.Errorf("projected conditions = %+v", dq.Conditions)
	}
	if dq.ObservedAt != q.ObservedAt || dq.Source != q.Source {
		t.Errorf("projected observed_at/source = %q / %q", dq.ObservedAt, dq.Source)
	}
}

// TestQueueZeroValuesAndOmittedPosition 验证显式 0 的等待/排队总数不被 omitempty 丢掉，
// 而缺失的位次保持 nil；Genet 的 queuePosition 缺失/为 0 时 runner 写 null。
func TestQueueZeroValuesAndOmittedPosition(t *testing.T) {
	raw := []byte(`{"phase":"deploying","queue":{"phase":"Running","pending":0,"inqueue":0,"running":1,"position":null,"status":"running","waiting_seconds":0,"total_queued":0,"source":"genet:/api/open/queue+services"}}`)
	s, err := Parse(raw)
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	if s.Queue.Position != nil {
		t.Errorf("position = %v, want nil", s.Queue.Position)
	}
	if s.Queue.WaitingSeconds == nil || *s.Queue.WaitingSeconds != 0 {
		t.Errorf("waiting_seconds = %v, want explicit 0 preserved", s.Queue.WaitingSeconds)
	}
	if s.Queue.TotalQueued == nil || *s.Queue.TotalQueued != 0 {
		t.Errorf("total_queued = %v, want explicit 0 preserved", s.Queue.TotalQueued)
	}
	doc := s.Project("")
	b, err := json.Marshal(doc.Queue)
	if err != nil {
		t.Fatalf("marshal projected queue: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if v, ok := m["position"]; !ok || v != nil {
		t.Errorf("projected queue JSON position = %v (present=%v), want null", v, ok)
	}
	if m["waiting_seconds"] != float64(0) || m["total_queued"] != float64(0) {
		t.Errorf("explicit zero fields lost in JSON: %s", b)
	}
	if _, ok := m["block_reason"]; ok {
		t.Errorf("missing block_reason must stay omitted: %s", b)
	}
}

// TestQueueLegacySnapshotCompat 验证旧 runner/fixtures 的队列对象（无新字段、position null）
// 仍能 Parse/Project；domain 序列化保持 pending/inqueue/running + position:null，不输出新键。
func TestQueueLegacySnapshotCompat(t *testing.T) {
	raw := []byte(`{"phase":"queued","queue":{"phase":"Pending","pending":3,"inqueue":1,"running":2,"position":null}}`)
	s, err := Parse(raw)
	if err != nil {
		t.Fatalf("legacy queue snapshot must still parse: %v", err)
	}
	q := s.Queue
	if q.Position != nil || q.Status != "" || q.Name != "" || q.PoolType != "" ||
		q.WaitingSeconds != nil || q.TotalQueued != nil || q.BlockReason != "" ||
		q.PodGroupName != "" || q.Conditions != nil || q.ObservedAt != "" || q.Source != "" {
		t.Errorf("old snapshot must not invent task-level fields: %+v", q)
	}
	doc := s.Project("")
	b, err := json.Marshal(doc.Queue)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	for _, k := range []string{"status", "name", "pool_type", "waiting_seconds", "total_queued",
		"block_reason", "pod_group_name", "conditions", "observed_at", "source"} {
		if _, ok := m[k]; ok {
			t.Errorf("legacy projection must not emit %q: %s", k, b)
		}
	}
	for k, want := range map[string]float64{"pending": 3, "inqueue": 1, "running": 2} {
		if m[k] != want {
			t.Errorf("legacy projection %s = %v, want %v", k, m[k], want)
		}
	}
	if v, ok := m["position"]; !ok || v != nil {
		t.Errorf("legacy projection position = %v (present=%v), want null", v, ok)
	}
	// domain 旧 JSON 解码兼容（缺新字段 / position 为 null）。
	var old domain.DeployQueue
	if err := json.Unmarshal([]byte(`{"phase":"Pending","pending":3,"inqueue":1,"running":2,"position":null}`), &old); err != nil {
		t.Fatalf("unmarshal old domain queue JSON: %v", err)
	}
	if old.Position != nil || old.Pending != 3 || old.Status != "" {
		t.Errorf("old domain JSON decode = %+v", old)
	}
}

// TestQueueValidationRejectsBadFields 验证队列新字段的校验：负数/非正位次/多行/超长/坏时间/超量条件。
func TestQueueValidationRejectsBadFields(t *testing.T) {
	valid := `{"phase":"queued","queue":{"pending":0,"inqueue":0,"running":0,"position":null}}`
	if _, err := Parse([]byte(valid)); err != nil {
		t.Fatalf("valid baseline rejected: %v", err)
	}
	long := func(n int) string { return strings.Repeat("x", n) }
	cases := map[string]string{
		"negative pending":          `{"pending":-1,"inqueue":0,"running":0,"position":null}`,
		"negative inqueue":          `{"pending":0,"inqueue":-2,"running":0,"position":null}`,
		"negative running":          `{"pending":0,"inqueue":0,"running":-3,"position":null}`,
		"zero position":             `{"pending":0,"inqueue":0,"running":0,"position":0}`,
		"negative position":         `{"pending":0,"inqueue":0,"running":0,"position":-2}`,
		"negative waiting_seconds":  `{"pending":0,"inqueue":0,"running":0,"position":3,"waiting_seconds":-1}`,
		"negative total_queued":     `{"pending":0,"inqueue":0,"running":0,"position":3,"total_queued":-1}`,
		"newline in status":         `{"pending":0,"inqueue":0,"running":0,"position":3,"status":"queued\nrunning"}`,
		"cr in name":                `{"pending":0,"inqueue":0,"running":0,"position":3,"name":"q\rx"}`,
		"newline in block_reason":   `{"pending":0,"inqueue":0,"running":0,"position":3,"block_reason":"a\nb"}`,
		"newline in pod_group_name": `{"pending":0,"inqueue":0,"running":0,"position":3,"pod_group_name":"pg\nx"}`,
		"newline in observed_at":    `{"pending":0,"inqueue":0,"running":0,"position":3,"observed_at":"2026-12-16T10:00:00Z\n"}`,
		"newline in source":         `{"pending":0,"inqueue":0,"running":0,"position":3,"source":"a\nb"}`,
		"bad observed_at":           `{"pending":0,"inqueue":0,"running":0,"position":3,"observed_at":"yesterday"}`,
		"overlong status":           `{"pending":0,"inqueue":0,"running":0,"position":3,"status":"` + long(65) + `"}`,
		"overlong name":             `{"pending":0,"inqueue":0,"running":0,"position":3,"name":"` + long(257) + `"}`,
		"overlong block_reason":     `{"pending":0,"inqueue":0,"running":0,"position":3,"block_reason":"` + long(1025) + `"}`,
		"overlong condition type":   `{"pending":0,"inqueue":0,"running":0,"position":3,"conditions":[{"type":"` + long(65) + `","status":"True","reason":"r","message":"m"}]}`,
		"newline in condition msg":  `{"pending":0,"inqueue":0,"running":0,"position":3,"conditions":[{"type":"T","status":"True","reason":"r","message":"m\nx"}]}`,
		"overlong condition msg":    `{"pending":0,"inqueue":0,"running":0,"position":3,"conditions":[{"type":"T","status":"True","reason":"r","message":"` + long(513) + `"}]}`,
	}
	for name, q := range cases {
		t.Run(name, func(t *testing.T) {
			raw := `{"phase":"queued","queue":` + q + `}`
			if s, err := Parse([]byte(raw)); err == nil {
				t.Fatalf("Parse accepted invalid queue (%s): %+v", name, s.Queue)
			}
		})
	}
	t.Run("too many conditions", func(t *testing.T) {
		var conds []string
		for i := 0; i < maxQueueConditions+1; i++ {
			conds = append(conds, `{"type":"T","status":"True","reason":"r","message":"m"}`)
		}
		raw := `{"phase":"queued","queue":{"pending":0,"inqueue":0,"running":0,"position":3,"conditions":[` + strings.Join(conds, ",") + `]}}`
		if _, err := Parse([]byte(raw)); err == nil {
			t.Fatal("too many conditions must be rejected")
		}
	})
	t.Run("max conditions accepted", func(t *testing.T) {
		var conds []string
		for i := 0; i < maxQueueConditions; i++ {
			conds = append(conds, `{"type":"T","status":"True","reason":"r","message":"m"}`)
		}
		raw := `{"phase":"queued","queue":{"pending":0,"inqueue":0,"running":0,"position":3,"conditions":[` + strings.Join(conds, ",") + `]}}`
		if _, err := Parse([]byte(raw)); err != nil {
			t.Fatalf("max conditions should be accepted: %v", err)
		}
	})
}
