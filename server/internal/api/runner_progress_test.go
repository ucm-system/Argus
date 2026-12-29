package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/config"
	"github.com/ucm-system/testplane/server/internal/store"
	"github.com/ucm-system/testplane/server/internal/taskfs"
)

func runnerProgressPathForTest(t *testing.T, root string, rr *store.RunnerRun) string {
	t.Helper()
	dir := filepath.Join(root, rr.TaskID, "attempts", strconv.Itoa(rr.AttemptNo), "runners", strconv.Itoa(rr.Seq))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(dir, runnerProgressFilename)
}

func serveRunnerProgressForTest(t *testing.T, srv *Server, rr *store.RunnerRun) RunnerProgressResponse {
	t.Helper()
	rec := httptest.NewRecorder()
	srv.serveRunnerProgress(rec, rr)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", rec.Code, rec.Body.String())
	}
	var out RunnerProgressResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("progress response is not JSON: %v, body=%s", err, rec.Body.String())
	}
	return out
}

func TestRunnerProgressReturnsValidatedSnapshot(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := &store.RunnerRun{TaskID: "t-20261217-PROG", AttemptNo: 2, Seq: 3}
	path := runnerProgressPathForTest(t, root, rr)
	body := `{"version":1,"label":"Progress","percent":42,"rows":["Progress:  42%|####      | 42/100","POST=42"],"updated_at":"2026-12-17T08:00:00.000Z","done":false}`
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	out := serveRunnerProgressForTest(t, srv, rr)
	if out.TaskID != rr.TaskID || out.AttemptNo != rr.AttemptNo || out.RunnerSeq != rr.Seq {
		t.Fatalf("identity mismatch: %+v", out)
	}
	if out.Progress == nil {
		t.Fatal("progress should not be nil")
	}
	if out.Progress.Percent != 42 || out.Progress.Label != "Progress" || len(out.Progress.Rows) != 2 || out.Progress.Done {
		t.Fatalf("unexpected progress: %+v", out.Progress)
	}
}

func TestRunnerProgressMissingIsNullNotAnError(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := &store.RunnerRun{TaskID: "t-20261217-NOPG", AttemptNo: 2, Seq: 1}
	out := serveRunnerProgressForTest(t, srv, rr)
	if out.Progress != nil {
		t.Fatalf("missing progress must be null, got %+v", out.Progress)
	}
}

func TestRunnerProgressRejectsMalformedOrUnsafeSnapshots(t *testing.T) {
	root := t.TempDir()
	rr := &store.RunnerRun{TaskID: "t-20261217-BADG", AttemptNo: 2, Seq: 2}
	path := runnerProgressPathForTest(t, root, rr)
	valid := `{"version":1,"label":"Progress","percent":50,"rows":["50%|##| 1/2"],"done":false}`
	cases := map[string]string{
		"not json":          `{"version":`,
		"wrong version":     strings.Replace(valid, `"version":1`, `"version":2`, 1),
		"no percent":        `{"version":1,"rows":["50%|##| 1/2"]}`,
		"percent too large": strings.Replace(valid, `"percent":50`, `"percent":101`, 1),
		"no rows":           `{"version":1,"percent":50,"rows":[]}`,
		"too many rows":     `{"version":1,"percent":50,"rows":["a","b","c","d","e"]}`,
		"newline in row":    `{"version":1,"percent":50,"rows":["line1\nline2"]}`,
		"oversized file":    strings.Repeat("x", maxRunnerProgressBytes+10),
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
			tfs, err := taskfs.Open(root, rr.TaskID)
			if err != nil {
				t.Fatal(err)
			}
			p, ok := readRunnerProgress(tfs, path)
			_ = tfs.Close()
			if ok || p != nil {
				t.Fatalf("invalid snapshot accepted: %+v", p)
			}
		})
	}
}
