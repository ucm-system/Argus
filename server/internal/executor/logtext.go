package executor

import (
	"bytes"
	"errors"
	"io"
	"strings"
)

// #363：kubelet / containerd 在容器日志不可读（Pod 已删除、容器已被清理）时，会把
// 错误文本当作响应体返回（HTTP 200，或非 2xx 被 client-go 转成 error）。这类文本
// 绝不是 runner 输出，必须在落盘/透传前拒绝，不能写进 stdout.log 或回给 UI。
//
// MaxK8sLogErrorBytes 是错误响应文本的长度上限：完整错误响应都很短；超过这个长度
// 的内容（正常日志）不再按错误文本判定，也避免读取大文件。
const MaxK8sLogErrorBytes = 8 << 10

// ErrK8sLogResponse 是"日志请求拿到了 K8s/containerd 错误响应"的哨兵错误。
var ErrK8sLogResponse = errors.New("executor: container log response is a Kubernetes/containerd error, not logs")

// K8sLogError 携带被拒绝的错误原文（供平台告警记录 log_error），errors.Is 可匹配
// ErrK8sLogResponse。
type K8sLogError struct {
	Text string
}

func (e *K8sLogError) Error() string {
	if e.Text == "" {
		return ErrK8sLogResponse.Error()
	}
	return ErrK8sLogResponse.Error() + ": " + e.Text
}

func (e *K8sLogError) Unwrap() error { return ErrK8sLogResponse }

// K8sLogErrorText 报告 text 是否是**整段** kubelet/containerd/apiserver 的容器日志
// 错误响应文本，而不是真实日志。
//
// 判定刻意保守：只接受短小的单行错误响应的完整内容（前后空白/换行不计）。正常日志
// 里出现这类字样（例如被测试工具打印的 kubectl 错误）不会被误判——只要它还有别的
// 内容或多行；调用方在落盘前用它检查整个响应体。
func K8sLogErrorText(text string) bool {
	s := strings.TrimSpace(strings.ReplaceAll(text, "\r\n", "\n"))
	if s == "" || len(s) > MaxK8sLogErrorBytes || strings.ContainsAny(s, "\r\n") {
		return false
	}
	lower := strings.ToLower(s)
	switch {
	case strings.HasPrefix(lower, "unable to retrieve container logs"):
		// "unable to retrieve container logs for containerd://<id>" / docker://… / 无后缀
		return true
	case strings.HasPrefix(lower, "unable to retrieve logs"):
		return true
	case strings.HasPrefix(lower, "error from server ("):
		// kubectl / API server 形态："Error from server (NotFound): pods \"x\" not found"
		return true
	case strings.HasPrefix(lower, "container ") && strings.Contains(lower, " is waiting to start"):
		// kubelet：container "runner" in pod "…" is waiting to start: ContainerCreating
		return true
	}
	return false
}

// guardLogStream 包装容器日志流：首次读取时先嗅探开头（整段或首行），识别到
// K8s/containerd 错误响应就返回 *K8sLogError，而不是把错误文本当正文交出去。
//
// full=true（Executor.Logs：终态 runner 的完整 stdout 采集，流会很快 EOF）嗅探
// 整段直到 EOF 或超过 MaxK8sLogErrorBytes；full=false（Executor.StreamLogs：持续
// follow 的实时流）只嗅探首行/EOF，不会把实时日志扣到缓冲区满才放出。
func guardLogStream(rc io.ReadCloser, full bool) io.ReadCloser {
	return &logStreamGuard{rc: rc, full: full}
}

type logStreamGuard struct {
	rc      io.ReadCloser
	full    bool
	buf     []byte
	err     error
	checked bool
}

func (g *logStreamGuard) Read(p []byte) (int, error) {
	if !g.checked {
		g.sniff()
		g.checked = true
	}
	if len(g.buf) > 0 {
		n := copy(p, g.buf)
		g.buf = g.buf[n:]
		return n, nil
	}
	if g.err != nil {
		err := g.err
		g.err = nil
		return 0, err
	}
	return g.rc.Read(p)
}

func (g *logStreamGuard) Close() error { return g.rc.Close() }

func (g *logStreamGuard) sniff() {
	chunk := make([]byte, 4096)
	for {
		if g.full {
			if len(g.buf) > MaxK8sLogErrorBytes {
				return
			}
		} else if bytes.IndexByte(g.buf, '\n') >= 0 || len(g.buf) > MaxK8sLogErrorBytes {
			return
		}
		n, err := g.rc.Read(chunk)
		if n > 0 {
			g.buf = append(g.buf, chunk[:n]...)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				text := string(g.buf)
				if K8sLogErrorText(text) {
					g.buf = nil
					g.err = &K8sLogError{Text: strings.TrimSpace(text)}
					return
				}
				g.err = io.EOF
				return
			}
			g.err = err
			return
		}
		if g.full {
			continue
		}
		// 实时流：拿到首行就判定，正常日志立刻放行（不改变 follow 的实时性）。
		if idx := bytes.IndexByte(g.buf, '\n'); idx >= 0 {
			line := string(g.buf[:idx])
			if K8sLogErrorText(line) {
				g.buf = nil
				g.err = &K8sLogError{Text: strings.TrimSpace(line)}
			}
			return
		}
	}
}
