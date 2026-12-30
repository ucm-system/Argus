package api

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/ucm-system/testplane/server/internal/config"
	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/store"
)

func serveRunnerLogsQueryForTest(
	t *testing.T,
	srv *Server,
	rr *store.RunnerRun,
	rawQuery string,
) *httptest.ResponseRecorder {
	t.Helper()
	url := "/api/v1/tasks/" + rr.TaskID + "/runners/" + strconv.Itoa(rr.Seq) + "/logs"
	if rawQuery != "" {
		url += "?" + rawQuery
	}
	req := httptest.NewRequest(http.MethodGet, url, nil)
	rec := httptest.NewRecorder()
	srv.serveRunnerLogs(rec, req, rr)
	return rec
}

func TestRunnerLogsTailBytesAndHeaders(t *testing.T) {
	root := t.TempDir()
	srv := &Server{cfg: &config.Config{StorageRoot: root}}
	rr := &store.RunnerRun{
		TaskID: "t-20261230-TAIL", AttemptNo: 1, Seq: 1,
		Name: "aisbench-perf", Role: domain.RoleTest,
		Status: string(domain.RunnerSucceeded),
	}
	dir := runnerLogsDirForTest(t, root, rr)

	var sb strings.Builder
	for i := 1; i <= 500; i++ {
		sb.WriteString("line-")
		sb.WriteString(strconv.Itoa(i))
		sb.WriteString(" payload-0123456789\n")
	}
	content := sb.String()
	writeRunnerLogForTest(t, dir, "stdout.log", content)

	// 1. Default read from offset=0 returns X-Log-Start / X-Log-Offset / X-Log-Size.
	rec := serveRunnerLogsQueryForTest(t, srv, rr, "limit=100")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if got := rec.Header().Get("X-Log-Start"); got != "0" {
		t.Fatalf("X-Log-Start = %q, want 0", got)
	}
	if got := rec.Header().Get("X-Log-Offset"); got != "100" {
		t.Fatalf("X-Log-Offset = %q, want 100", got)
	}
	if got := rec.Header().Get("X-Log-Size"); got != strconv.Itoa(len(content)) {
		t.Fatalf("X-Log-Size = %q, want %d", got, len(content))
	}

	// 2. tail_bytes starts near the end and aligns to a clean line boundary.
	recTail := serveRunnerLogsQueryForTest(t, srv, rr, "tail_bytes=200")
	if recTail.Code != http.StatusOK {
		t.Fatalf("tail status = %d, want 200, body=%s", recTail.Code, recTail.Body.String())
	}
	body := recTail.Body.String()
	if !strings.HasPrefix(body, "line-") {
		t.Fatalf("tail_bytes did not align to line boundary, got prefix: %q", body[:min(24, len(body))])
	}
	if !strings.HasSuffix(body, "line-500 payload-0123456789\n") {
		t.Fatalf("tail_bytes missing last line: %q", body)
	}
	start, err := strconv.Atoi(recTail.Header().Get("X-Log-Start"))
	if err != nil || start <= 0 {
		t.Fatalf("X-Log-Start = %q, want > 0", recTail.Header().Get("X-Log-Start"))
	}
	if got := recTail.Header().Get("X-Log-Offset"); got != strconv.Itoa(len(content)) {
		t.Fatalf("X-Log-Offset = %q, want %d", got, len(content))
	}

	// 3. tail_bytes larger than file size starts at 0.
	recAll := serveRunnerLogsQueryForTest(t, srv, rr, "tail_bytes=999999")
	if recAll.Code != http.StatusOK {
		t.Fatalf("tail all status = %d, want 200", recAll.Code)
	}
	if got := recAll.Header().Get("X-Log-Start"); got != "0" {
		t.Fatalf("X-Log-Start = %q, want 0", got)
	}

	// 4. offset + tail_bytes together returns 400.
	recBad := serveRunnerLogsQueryForTest(t, srv, rr, "offset=10&tail_bytes=200")
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("offset+tail_bytes status = %d, want 400", recBad.Code)
	}

	// 5. Invalid tail_bytes returns 400.
	recZero := serveRunnerLogsQueryForTest(t, srv, rr, "tail_bytes=0")
	if recZero.Code != http.StatusBadRequest {
		t.Fatalf("tail_bytes=0 status = %d, want 400", recZero.Code)
	}
}
