package api

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// 2026-12 审计 P1-01 / P1-02 的回归：Runner 可在共享产物目录植入 symlink，并写入任意 HTML。
// 文件接口不得读到 Task 目录之外的内容；浏览器可渲染的产物类型不得在 Argus 源下直接执行脚本。

const auditToken = "eyJhbGciOiJSUzI1NiJ9.CONTROL-PLANE-SERVICEACCOUNT-TOKEN"

// plantSymlinkTask 在 Task 目录里布置：一个正常文件、指向控制面 token 文件的末级 symlink、
// 指向外部目录的中间目录 symlink、指向兄弟 Task 的 symlink，以及 Task 目录内的合法链接。
// 返回 token 文件路径；本机无 symlink 权限时 skip。
func plantSymlinkTask(t *testing.T, srv *Server) (taskID, outside string) {
	t.Helper()
	rec := srv.do(t, http.MethodPost, "/api/v1/tasks", manifestJSON)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("提交 Task 失败: %d %s", rec.Code, rec.Body.String())
	}
	taskID, _ = decodeBody(t, rec)["task"].(map[string]any)["id"].(string)
	if taskID == "" {
		t.Fatalf("响应缺少 task.id: %s", rec.Body.String())
	}

	outside = filepath.Join(t.TempDir(), "control-plane", "token")
	if err := os.MkdirAll(filepath.Dir(outside), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outside, []byte(auditToken), 0o600); err != nil {
		t.Fatal(err)
	}
	raw := filepath.Join(srv.cfg.StorageRoot, taskID, "output", "raw")
	if err := os.MkdirAll(raw, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(raw, "ok.txt"), []byte("legit artifact\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	sibling := filepath.Join(srv.cfg.StorageRoot, "20261228-sibling", "output", "result.json")
	if err := os.MkdirAll(filepath.Dir(sibling), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sibling, []byte(`{"task_id":"20261228-sibling"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	links := map[string]string{
		"serviceaccount-token.txt": outside,               // 末级 symlink → 控制面凭据
		"secrets":                  filepath.Dir(outside), // 中间目录 symlink → 外部目录
		"sibling-result.json":      sibling,               // 跨 Task
		"latest.txt":               "ok.txt",              // Task 内合法链接
	}
	for name, target := range links {
		if err := os.Symlink(target, filepath.Join(raw, name)); err != nil {
			if runtime.GOOS == "windows" && strings.Contains(err.Error(), "privilege") {
				t.Skipf("本机无创建 symlink 权限：%v", err)
			}
			t.Fatalf("symlink %s: %v", name, err)
		}
	}
	return taskID, outside
}

func getFile(t *testing.T, srv *Server, taskID, p string) *httptest.ResponseRecorder {
	t.Helper()
	return srv.do(t, http.MethodGet, "/api/v1/tasks/"+taskID+"/files?path="+url.QueryEscape(p), "")
}

// TestIT_FilesSymlinkEscapeRejected 复现审计原文：GET /files 读到指向 ServiceAccount token
// 的链接时必须拒绝（400），且响应任何位置都不得出现目标文件内容。
func TestIT_FilesSymlinkEscapeRejected(t *testing.T) {
	srv, st, cleanup := integrationServer(t)
	defer cleanup()
	if err := st.SeedDefaults(context.Background()); err != nil {
		t.Fatalf("seed: %v", err)
	}
	taskID, _ := plantSymlinkTask(t, srv)

	cases := map[string]int{
		"output/raw/serviceaccount-token.txt": http.StatusBadRequest,
		"output/raw/secrets/token":            http.StatusBadRequest,
		"output/raw/sibling-result.json":      http.StatusBadRequest,
		"output/raw/ok.txt":                   http.StatusOK,
		"output/raw/latest.txt":               http.StatusOK,
	}
	for p, want := range cases {
		rec := getFile(t, srv, taskID, p)
		if rec.Code != want {
			t.Errorf("GET %s = %d，应为 %d：%s", p, rec.Code, want, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "SERVICEACCOUNT-TOKEN") {
			t.Errorf("GET %s 泄露了 Task 目录之外的文件内容", p)
		}
	}
	// 签名链接入口（报告 iframe 内的相对链接）走同一实现。
	rec := srv.do(t, http.MethodGet, "/artifact-links/"+srv.signArtifactLink(taskID, "output/raw/serviceaccount-token.txt"), "")
	if rec.Code != http.StatusBadRequest || strings.Contains(rec.Body.String(), "SERVICEACCOUNT-TOKEN") {
		t.Errorf("签名链接读取逃逸 symlink = %d %s", rec.Code, rec.Body.String())
	}
}

// TestIT_BundleOmitsSymlinkTargets：打包下载同样不得把 Task 目录之外的文件内容打进 zip。
func TestIT_BundleOmitsSymlinkTargets(t *testing.T) {
	srv, st, cleanup := integrationServer(t)
	defer cleanup()
	if err := st.SeedDefaults(context.Background()); err != nil {
		t.Fatalf("seed: %v", err)
	}
	taskID, outside := plantSymlinkTask(t, srv)
	// report.json 是 bundle 必打包项：把它换成指向控制面 token 的链接。
	if err := os.Symlink(outside, filepath.Join(srv.cfg.StorageRoot, taskID, "report.json")); err != nil {
		t.Fatal(err)
	}

	rec := srv.do(t, http.MethodGet, "/api/v1/tasks/"+taskID+"/bundle", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("bundle = %d %s", rec.Code, rec.Body.String())
	}
	zr, err := zip.NewReader(bytes.NewReader(rec.Body.Bytes()), int64(rec.Body.Len()))
	if err != nil {
		t.Fatalf("不是合法 zip：%v", err)
	}
	var man bundleManifest
	var sawUnsafe bool
	for _, zf := range zr.File {
		rc, err := zf.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(rc)
		_ = rc.Close()
		if bytes.Contains(data, []byte("SERVICEACCOUNT-TOKEN")) {
			t.Errorf("zip 条目 %s 包含 Task 目录之外的文件内容", zf.Name)
		}
		if zf.Name == "MANIFEST.json" {
			if err := json.Unmarshal(data, &man); err != nil {
				t.Fatalf("MANIFEST.json 解析失败：%v", err)
			}
		}
	}
	for _, m := range man.Missing {
		if m.Path == "report.json" && m.Reason == "unsafe_path" {
			sawUnsafe = true
		}
	}
	if !sawUnsafe {
		t.Errorf("MANIFEST.missing 应把 report.json 记为 unsafe_path：%+v", man.Missing)
	}
}

// TestIT_FilesHTMLDownloadedNotRendered：原始 HTML / SVG 产物 URL 必须以 attachment 返回，
// 并带 nosniff——直接导航该 URL 的浏览器不得在 Argus 源下执行 Runner 写入的脚本。
func TestIT_FilesHTMLDownloadedNotRendered(t *testing.T) {
	srv, st, cleanup := integrationServer(t)
	defer cleanup()
	if err := st.SeedDefaults(context.Background()); err != nil {
		t.Fatalf("seed: %v", err)
	}
	rec := srv.do(t, http.MethodPost, "/api/v1/tasks", manifestJSON)
	taskID, _ := decodeBody(t, rec)["task"].(map[string]any)["id"].(string)

	raw := filepath.Join(srv.cfg.StorageRoot, taskID, "output", "raw")
	if err := os.MkdirAll(raw, 0o755); err != nil {
		t.Fatal(err)
	}
	const xss = `<html><body><script>document.body.dataset.auditXss="executed"</script>report</body></html>`
	files := map[string]string{
		"result.html":  xss,
		"chart.svg":    `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
		"notes.txt":    "plain text that looks like <script>alert(1)</script>",
		"manifest.xml": `<?xml version="1.0"?><doc/>`,
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(raw, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	expect := map[string]struct {
		disposition string
		contentType string
	}{
		"output/raw/result.html":  {"attachment", "text/html"},
		"output/raw/chart.svg":    {"attachment", "application/octet-stream"},
		"output/raw/manifest.xml": {"attachment", "application/octet-stream"},
		"output/raw/notes.txt":    {"inline", "text/plain"},
	}
	for p, want := range expect {
		rec := getFile(t, srv, taskID, p)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s = %d %s", p, rec.Code, rec.Body.String())
		}
		h := rec.Header()
		if cd := h.Get("Content-Disposition"); !strings.HasPrefix(cd, want.disposition+";") {
			t.Errorf("GET %s Content-Disposition = %q，应以 %q 开头", p, cd, want.disposition)
		}
		if ct := h.Get("Content-Type"); !strings.HasPrefix(ct, want.contentType) {
			t.Errorf("GET %s Content-Type = %q，应以 %q 开头", p, ct, want.contentType)
		}
		if h.Get("X-Content-Type-Options") != "nosniff" {
			t.Errorf("GET %s 缺少 X-Content-Type-Options: nosniff", p)
		}
	}
	// 应用内预览（sandbox iframe + srcDoc）依赖接口仍返回改写后的 HTML 正文。
	rec = getFile(t, srv, taskID, "output/raw/result.html")
	if !strings.Contains(rec.Body.String(), `dataset.auditXss="executed"`) {
		t.Errorf("result.html 正文应原样（经链接改写）返回：%q", rec.Body.String())
	}
}
