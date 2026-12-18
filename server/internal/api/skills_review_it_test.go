package api

// PR #407 评审回归：唯一草稿 Skill 删除后 seq 不复用；PUT 与 publish / discard 并发无死锁、无脏写。

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
)

func TestSkills_DiscardUniqueDraftKeepsSeqMonotonic(t *testing.T) {
	e := newAdminTestEnv(t)
	slug1 := uniqueSkillSlug("seq-before")
	created := requireStatus(t, e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug1, nil), "ops"), http.StatusCreated)
	id := created["id"].(string)
	seq1 := int(created["seq"].(float64))

	rec := e.do(http.MethodDelete, "/api/v1/skills/"+id+"/versions/1", "", "ops")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("丢弃唯一草稿应按 204，得到 %d body=%s", rec.Code, rec.Body.String())
	}
	requireError(t, e.do(http.MethodGet, "/api/v1/skills/"+id, "", "viewer"), http.StatusNotFound, "NOT_FOUND")

	slug2 := uniqueSkillSlug("seq-after")
	created2 := requireStatus(t, e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug2, nil), "ops"), http.StatusCreated)
	seq2 := int(created2["seq"].(float64))
	if seq2 <= seq1 {
		t.Fatalf("删除唯一草稿 Skill 后 seq 被复用: before=%d after=%d", seq1, seq2)
	}
}

func TestSkills_ConcurrentDraftEditWithPublishOrDiscard(t *testing.T) {
	e := newAdminTestEnv(t)
	oldV2 := "# old v2\n"
	newV2 := "# new v2 concurrency\n"

	for round := 0; round < 10; round++ {
		slug := uniqueSkillSlug(fmt.Sprintf("race-publish-%d", round))
		created := requireStatus(t, e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil), "ops"), http.StatusCreated)
		id := created["id"].(string)
		requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/versions", skillVersionBody(oldV2, nil, "old"), "ops"), http.StatusCreated)

		start := make(chan struct{})
		var wg sync.WaitGroup
		var putCode, publishCode int
		var putBody string
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			rec := e.do(http.MethodPut, "/api/v1/skills/"+id+"/versions/2", skillVersionBody(newV2, nil, "new"), "ops")
			putCode, putBody = rec.Code, rec.Body.String()
		}()
		go func() {
			defer wg.Done()
			<-start
			rec := e.do(http.MethodPost, "/api/v1/skills/"+id+"/publish", `{"version":2}`, "ops")
			publishCode = rec.Code
		}()
		close(start)
		wg.Wait()
		if publishCode != http.StatusOK {
			t.Fatalf("round %d: publish 应成功，得到 %d", round, publishCode)
		}
		if putCode != http.StatusOK && putCode != http.StatusConflict {
			t.Fatalf("round %d: PUT vs publish 不应 500/死锁，得到 %d body=%s", round, putCode, putBody)
		}
		pub := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/published/"+slug, "", "viewer"), http.StatusOK)
		ver := pub["version"].(map[string]any)
		content := ver["content"].(string)
		if !strings.Contains(content, "v2") || (!strings.Contains(content, "old v2") && !strings.Contains(content, "new v2 concurrency")) {
			t.Fatalf("round %d: 已发布内容既不是旧草稿也不是新草稿: %q", round, content)
		}
		if ver["locked"] != true {
			t.Fatalf("round %d: 已发布版本应 locked=true", round)
		}
	}

	for round := 0; round < 10; round++ {
		slug := uniqueSkillSlug(fmt.Sprintf("race-discard-%d", round))
		created := requireStatus(t, e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil), "ops"), http.StatusCreated)
		id := created["id"].(string)
		requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+id+"/versions", skillVersionBody(oldV2, nil, "old"), "ops"), http.StatusCreated)

		start := make(chan struct{})
		var wg sync.WaitGroup
		var putCode, deleteCode int
		var putBody string
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			rec := e.do(http.MethodPut, "/api/v1/skills/"+id+"/versions/2", skillVersionBody(newV2, nil, "new"), "ops")
			putCode, putBody = rec.Code, rec.Body.String()
		}()
		go func() {
			defer wg.Done()
			<-start
			rec := e.do(http.MethodDelete, "/api/v1/skills/"+id+"/versions/2", "", "ops")
			deleteCode = rec.Code
		}()
		close(start)
		wg.Wait()
		if deleteCode != http.StatusNoContent {
			t.Fatalf("round %d: discard 应 204，得到 %d", round, deleteCode)
		}
		if putCode != http.StatusOK && putCode != http.StatusConflict && putCode != http.StatusNotFound {
			t.Fatalf("round %d: PUT vs discard 不应 500/死锁，得到 %d body=%s", round, putCode, putBody)
		}
		detail := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+id, "", "viewer"), http.StatusOK)
		sk := detail["skill"].(map[string]any)
		if sk["latest_version"] != float64(1) {
			t.Fatalf("round %d: 丢弃后 latest_version 应回退到 1: %v", round, sk)
		}
	}
}

func TestDeployYamls_ConcurrentDraftEditWithPublishOrDiscard(t *testing.T) {
	e := newAdminTestEnv(t)
	oldV2 := "service:\n  role: engine\n  type: ClusterIP\n  port: 8080\n"
	newV2 := "service:\n  role: engine\n  type: ClusterIP\n  port: 8081\n"
	appendV2 := func(yaml string) string {
		b, _ := json.Marshal(map[string]any{"yaml": yaml, "note": "v2"})
		return string(b)
	}

	for round := 0; round < 10; round++ {
		model := uniqueAdminName(fmt.Sprintf("race-yaml-publish-%d", round))
		created := requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls", deployYamlCreateBody(model, deployYamlV1, "v1"), "ops"), http.StatusCreated)
		id := created["id"].(string)
		requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls/"+id+"/versions", appendV2(oldV2), "ops"), http.StatusCreated)

		start := make(chan struct{})
		var wg sync.WaitGroup
		var putCode, publishCode int
		var putBody string
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			rec := e.do(http.MethodPut, "/api/v1/deploy-yamls/"+id+"/versions/2", appendV2(newV2), "ops")
			putCode, putBody = rec.Code, rec.Body.String()
		}()
		go func() {
			defer wg.Done()
			<-start
			rec := e.do(http.MethodPost, "/api/v1/deploy-yamls/"+id+"/publish", `{"version":2}`, "ops")
			publishCode = rec.Code
		}()
		close(start)
		wg.Wait()
		if publishCode != http.StatusOK {
			t.Fatalf("round %d: publish 应成功，得到 %d", round, publishCode)
		}
		if putCode != http.StatusOK && putCode != http.StatusConflict {
			t.Fatalf("round %d: PUT vs publish 不应 500/死锁，得到 %d body=%s", round, putCode, putBody)
		}
		pub := requireStatus(t, e.do(http.MethodGet, "/api/v1/deploy-yamls/"+id+"/published", "", "viewer"), http.StatusOK)
		if pub["locked"] != true {
			t.Fatalf("round %d: 已发布版本应 locked=true", round)
		}
		if got := pub["yaml"]; got != oldV2 && got != newV2 {
			t.Fatalf("round %d: 已发布 yaml 既不是旧版本也不是新版本: %v", round, got)
		}
	}

	for round := 0; round < 10; round++ {
		model := uniqueAdminName(fmt.Sprintf("race-yaml-discard-%d", round))
		created := requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls", deployYamlCreateBody(model, deployYamlV1, "v1"), "ops"), http.StatusCreated)
		id := created["id"].(string)
		requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls/"+id+"/versions", appendV2(oldV2), "ops"), http.StatusCreated)

		start := make(chan struct{})
		var wg sync.WaitGroup
		var putCode, deleteCode int
		var putBody string
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			rec := e.do(http.MethodPut, "/api/v1/deploy-yamls/"+id+"/versions/2", appendV2(newV2), "ops")
			putCode, putBody = rec.Code, rec.Body.String()
		}()
		go func() {
			defer wg.Done()
			<-start
			rec := e.do(http.MethodDelete, "/api/v1/deploy-yamls/"+id+"/versions/2", "", "ops")
			deleteCode = rec.Code
		}()
		close(start)
		wg.Wait()
		if deleteCode != http.StatusNoContent {
			t.Fatalf("round %d: discard 应 204，得到 %d", round, deleteCode)
		}
		if putCode != http.StatusOK && putCode != http.StatusConflict && putCode != http.StatusNotFound {
			t.Fatalf("round %d: PUT vs discard 不应 500/死锁，得到 %d body=%s", round, putCode, putBody)
		}
		detail := requireStatus(t, e.do(http.MethodGet, "/api/v1/deploy-yamls/"+id, "", "viewer"), http.StatusOK)
		entry := detail["entry"].(map[string]any)
		if entry["latest_version"] != float64(1) {
			t.Fatalf("round %d: 丢弃后 latest_version 应回退到 1: %v", round, entry)
		}
	}
}

func TestLibraries_RollbackClearsHasUnpublishedCandidate(t *testing.T) {
	e := newAdminTestEnv(t)
	yamlV1 := "service:\n  role: engine\n  type: ClusterIP\n  port: 80\n"
	yamlV2 := "service:\n  role: engine\n  type: ClusterIP\n  port: 8080\n"
	model := uniqueAdminName("rollback-flag")
	created := requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls", deployYamlCreateBody(model, yamlV1, "v1"), "ops"), http.StatusCreated)
	yid := created["id"].(string)
	if created["has_unpublished_candidate"] != true {
		t.Fatalf("YAML 新条目 latest v1 未锁定，应 has_unpublished_candidate=true: %v", created)
	}
	requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls/"+yid+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	b, _ := json.Marshal(map[string]any{"yaml": yamlV2, "note": "v2"})
	requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls/"+yid+"/versions", string(b), "ops"), http.StatusCreated)
	requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls/"+yid+"/publish", `{"version":2}`, "ops"), http.StatusOK)
	requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls/"+yid+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	detail := requireStatus(t, e.do(http.MethodGet, "/api/v1/deploy-yamls/"+yid, "", "viewer"), http.StatusOK)
	entry := detail["entry"].(map[string]any)
	if entry["latest_version"] != float64(2) || entry["published_version"] != float64(1) || entry["has_unpublished_candidate"] != false {
		t.Fatalf("YAML 回滚到 v1 后 v2 已锁定，不应报告未发布候选: %v", entry)
	}
	b3, _ := json.Marshal(map[string]any{"yaml": yamlV1, "note": "v3"})
	requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls/"+yid+"/versions", string(b3), "ops"), http.StatusCreated)
	detail = requireStatus(t, e.do(http.MethodGet, "/api/v1/deploy-yamls/"+yid, "", "viewer"), http.StatusOK)
	if detail["entry"].(map[string]any)["has_unpublished_candidate"] != true {
		t.Fatalf("YAML 追加未发布 v3 后 has_unpublished_candidate 应为 true: %v", detail["entry"])
	}

	slug := uniqueSkillSlug("rollback-flag")
	skCreated := requireStatus(t, e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil), "ops"), http.StatusCreated)
	sid := skCreated["id"].(string)
	if skCreated["has_unpublished_candidate"] != true {
		t.Fatalf("Skill 新草稿 v1 未锁定，应 has_unpublished_candidate=true: %v", skCreated)
	}
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+sid+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+sid+"/versions", skillVersionBody("# v2\n", nil, "v2"), "ops"), http.StatusCreated)
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+sid+"/publish", `{"version":2}`, "ops"), http.StatusOK)
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+sid+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	sk := requireStatus(t, e.do(http.MethodGet, "/api/v1/skills/"+sid, "", "viewer"), http.StatusOK)["skill"].(map[string]any)
	if sk["latest_version"] != float64(2) || sk["published_version"] != float64(1) || sk["has_unpublished_candidate"] != false {
		t.Fatalf("Skill 回滚到 v1 后 v2 已锁定，不应报告未发布候选: %v", sk)
	}
}

func TestLibraries_PATCHPreservesHasUnpublishedCandidate(t *testing.T) {
	e := newAdminTestEnv(t)
	model := uniqueAdminName("patch-flag")
	created := requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls", deployYamlCreateBody(model, deployYamlV1, "v1"), "ops"), http.StatusCreated)
	yid := created["id"].(string)
	patchBody, _ := json.Marshal(map[string]any{"model": model + "-patched"})
	patched := requireStatus(t, e.do(http.MethodPatch, "/api/v1/deploy-yamls/"+yid, string(patchBody), "ops"), http.StatusOK)
	if patched["has_unpublished_candidate"] != true {
		t.Fatalf("YAML PATCH（草稿 v1 未锁定）应保留 has_unpublished_candidate=true: %v", patched)
	}
	requireStatus(t, e.do(http.MethodPost, "/api/v1/deploy-yamls/"+yid+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	patched = requireStatus(t, e.do(http.MethodPatch, "/api/v1/deploy-yamls/"+yid, string(patchBody), "ops"), http.StatusOK)
	if patched["has_unpublished_candidate"] != false {
		t.Fatalf("YAML PATCH（v1 已发布锁定）应返回 has_unpublished_candidate=false: %v", patched)
	}

	slug := uniqueSkillSlug("patch-flag")
	skCreated := requireStatus(t, e.do(http.MethodPost, "/api/v1/skills", skillCreateBody(slug, nil), "ops"), http.StatusCreated)
	sid := skCreated["id"].(string)
	skillPatch := `{"title":"patch flag title"}`
	skPatched := requireStatus(t, e.do(http.MethodPatch, "/api/v1/skills/"+sid, skillPatch, "ops"), http.StatusOK)
	if skPatched["has_unpublished_candidate"] != true {
		t.Fatalf("Skill PATCH（草稿 v1 未锁定）应保留 has_unpublished_candidate=true: %v", skPatched)
	}
	requireStatus(t, e.do(http.MethodPost, "/api/v1/skills/"+sid+"/publish", `{"version":1}`, "ops"), http.StatusOK)
	skPatched = requireStatus(t, e.do(http.MethodPatch, "/api/v1/skills/"+sid, skillPatch, "ops"), http.StatusOK)
	if skPatched["has_unpublished_candidate"] != false {
		t.Fatalf("Skill PATCH（v1 已发布锁定）应返回 has_unpublished_candidate=false: %v", skPatched)
	}
}
