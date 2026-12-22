package api

import (
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/config"
)

func testArtifactServer() *Server {
	return &Server{cfg: &config.Config{SessionSecret: []byte("0123456789abcdef0123456789abcdef")}}
}

func TestRewriteReportArtifactLinksSignsRelativeFiles(t *testing.T) {
	s := testArtifactServer()
	doc := `<a href="raw/agent/astropy__astropy-12907.traj.json">轨迹</a>` +
		`<a href="raw/llm-requests.jsonl">raw/llm-requests.jsonl</a>` +
		`<a href="https://example.com/x">external</a><a href="#top">top</a>`
	out := rewriteReportArtifactLinks(doc, "t-20261221-H0KC", "runners/swe-645c0b/result.html", s.signArtifactLink)
	if !strings.Contains(out, `/artifact-links/`) {
		t.Fatalf("relative report links should be rewritten to signed links: %s", out)
	}
	if strings.Contains(out, `href="raw/agent/`) || strings.Contains(out, `href="raw/llm-requests.jsonl"`) {
		t.Fatalf("raw relative links must be replaced: %s", out)
	}
	if !strings.Contains(out, `href="https://example.com/x"`) || !strings.Contains(out, `href="#top"`) {
		t.Fatalf("external/anchor links must stay unchanged: %s", out)
	}
	// Extract the trajectory token and verify claims/task-relative resolution.
	const prefix = `href="/artifact-links/`
	start := strings.Index(out, prefix)
	if start < 0 {
		t.Fatal("missing signed link")
	}
	rest := out[start+len(prefix):]
	end := strings.IndexByte(rest, '"')
	token := rest[:end]
	claims, ok := s.validateArtifactLink(token)
	if !ok {
		t.Fatal("issued token should validate")
	}
	if claims.TaskID != "t-20261221-H0KC" ||
		claims.Path != "runners/swe-645c0b/raw/agent/astropy__astropy-12907.traj.json" {
		t.Fatalf("unexpected claims: %+v", claims)
	}
	// Different task/path/expiry or altered signature must fail.
	parts := strings.Split(token, ".")
	parts[1] = "x" + parts[1]
	if _, ok := s.validateArtifactLink(strings.Join(parts, ".")); ok {
		t.Fatal("tampered token must be rejected")
	}
	if _, ok := s.validateArtifactLink("not-a-token"); ok {
		t.Fatal("malformed token must be rejected")
	}
	// Another Server instance with a different session key cannot validate.
	other := &Server{cfg: &config.Config{SessionSecret: []byte("abcdef0123456789abcdef0123456789")}}
	if _, ok := other.validateArtifactLink(token); ok {
		t.Fatal("token signed with another key must be rejected")
	}
}

func TestRewriteReportArtifactLinksRejectsTraversal(t *testing.T) {
	s := testArtifactServer()
	doc := `<a href="../../../../etc/passwd">x</a><a href="/raw/absolute.json">a</a>`
	out := rewriteReportArtifactLinks(doc, "t-1", "runners/swe-x/result.html", s.signArtifactLink)
	if strings.Contains(out, "/artifact-links/") {
		t.Fatalf("path traversal/absolute links must not be signed: %s", out)
	}
}
