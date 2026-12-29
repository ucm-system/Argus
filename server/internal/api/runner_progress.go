package api

import (
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/ucm-system/testplane/server/internal/store"
	"github.com/ucm-system/testplane/server/internal/taskfs"
)

// Runner progress side channel（调研 docs/research/tqdm-streaming 后的实现）：
// AISBench runner 侧适配器把 tqdm 当前行写成
// <runner-output>/.argus-progress.json；它不是日志文件，因此不受 containerd
// 的换行组帧、64 KiB 分块或前端 2 MiB 日志预览预算影响。平台只校验并透传
// 这一小段已渲染的进度文本，不解析 AISBench 业务语义。
const (
	runnerProgressFilename = ".argus-progress.json"
	maxRunnerProgressBytes = 32 << 10
	maxRunnerProgressRows  = 4
)

// RunnerProgress 是给 UI 的已渲染进度快照；rows 是去掉 ANSI 的当前进度行。
type RunnerProgress struct {
	Version   int      `json:"version"`
	Label     string   `json:"label"`
	Percent   int      `json:"percent"`
	Rows      []string `json:"rows"`
	UpdatedAt string   `json:"updated_at,omitempty"`
	Done      bool     `json:"done"`
}

// RunnerProgressResponse 是 GET .../progress 的响应。progress=null 表示该 runner
// 尚未产出（非 AISBench runner、或第一条进度还没出现），不是错误。
type RunnerProgressResponse struct {
	TaskID    string          `json:"task_id"`
	AttemptNo int             `json:"attempt_no"`
	RunnerSeq int             `json:"runner_seq"`
	Progress  *RunnerProgress `json:"progress"`
}

func (s *Server) handleTaskRunnerProgress(w http.ResponseWriter, r *http.Request) {
	_, rr, err := s.runnerKeyFromURL(r)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	s.serveRunnerProgress(w, rr)
}

func (s *Server) handleAttemptRunnerProgress(w http.ResponseWriter, r *http.Request) {
	_, rr, err := s.runnerKeyFromURL(r)
	if err != nil {
		s.failErr(w, r, err)
		return
	}
	s.serveRunnerProgress(w, rr)
}

func (s *Server) serveRunnerProgress(w http.ResponseWriter, rr *store.RunnerRun) {
	response := RunnerProgressResponse{
		TaskID:    rr.TaskID,
		AttemptNo: rr.AttemptNo,
		RunnerSeq: rr.Seq,
	}
	path := filepath.Join(s.runnerDirForRun(rr), runnerProgressFilename)
	// 进度文件由 Runner 写入：经 taskfs 读取，不跟随逃逸出 Task 目录的 symlink（P1-01）。
	tfs, err := s.taskFS(rr.TaskID)
	if err != nil {
		writeJSON(w, http.StatusOK, response)
		return
	}
	defer func() { _ = tfs.Close() }()
	if progress, ok := readRunnerProgress(tfs, path); ok {
		response.Progress = progress
	}
	writeJSON(w, http.StatusOK, response)
}

// readRunnerProgress 读取并收窄 runner 写的进度文件。文件缺失、损坏、超限或
// 字段不合规都按「暂无进度」处理（best effort 的 UI 遥测，不把 runner 输出当可信
// API，也不让坏文件拖垮日志面板）。
func readRunnerProgress(tfs *taskfs.FS, path string) (*RunnerProgress, bool) {
	f, _, err := tfs.Open(path)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxRunnerProgressBytes+1))
	if err != nil || len(data) == 0 || len(data) > maxRunnerProgressBytes {
		return nil, false
	}
	var raw struct {
		Version   int      `json:"version"`
		Label     string   `json:"label"`
		Percent   *int     `json:"percent"`
		Rows      []string `json:"rows"`
		UpdatedAt string   `json:"updated_at"`
		Done      bool     `json:"done"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, false
	}
	if raw.Version != 1 || raw.Percent == nil || *raw.Percent < 0 || *raw.Percent > 100 {
		return nil, false
	}
	if len(raw.Rows) == 0 || len(raw.Rows) > maxRunnerProgressRows {
		return nil, false
	}
	if utf8.RuneCountInString(raw.Label) > 120 || utf8.RuneCountInString(raw.UpdatedAt) > 64 {
		return nil, false
	}
	if strings.ContainsAny(raw.Label, "\r\n\x00") || strings.ContainsAny(raw.UpdatedAt, "\r\n\x00") {
		return nil, false
	}
	rows := make([]string, 0, len(raw.Rows))
	for _, row := range raw.Rows {
		if utf8.RuneCountInString(row) > 2048 || strings.ContainsAny(row, "\r\n\x00") {
			return nil, false
		}
		if strings.TrimSpace(row) != "" {
			rows = append(rows, row)
		}
	}
	if len(rows) == 0 {
		return nil, false
	}
	return &RunnerProgress{
		Version:   raw.Version,
		Label:     raw.Label,
		Percent:   *raw.Percent,
		Rows:      rows,
		UpdatedAt: raw.UpdatedAt,
		Done:      raw.Done,
	}, true
}
