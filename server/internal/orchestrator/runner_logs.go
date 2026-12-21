package orchestrator

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/ucm-system/testplane/server/internal/domain"
	"github.com/ucm-system/testplane/server/internal/ports"
)

// followLogsExecutor is an optional live-log capability of the executor. The
// orchestrator falls back to the terminal captureRunnerLogs path when the
// executor does not implement it (e.g. older/test executors).
type followLogsExecutor interface {
	FollowLogs(context.Context, ports.JobHandle) (io.ReadCloser, error)
}

// runnerLogFollower streams one runner Pod's stdout into logs/stdout.log from
// the moment the Job is started (issue #417). API log reads therefore see
// content while the runner is still running. The terminal capture path waits
// for this follower and only falls back to Logs() when live capture failed or
// the executor has no FollowLogs capability.
type runnerLogFollower struct {
	cancel   context.CancelFunc
	terminal chan struct{}
	done     chan struct{}
	logsDir  string

	closeTerminal sync.Once
	mu            sync.Mutex
	wroteAny      bool
	err           error
}

func (f *runnerLogFollower) signalTerminal() {
	f.closeTerminal.Do(func() { close(f.terminal) })
}

func (f *runnerLogFollower) setWrote() {
	f.mu.Lock()
	f.wroteAny = true
	f.mu.Unlock()
}

func (f *runnerLogFollower) setErr(err error) {
	f.mu.Lock()
	f.err = err
	f.mu.Unlock()
}

func (f *runnerLogFollower) state() (wroteAny bool, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.wroteAny, f.err
}

func (s *Scheduler) startRunnerLogFollower(ctx context.Context, k domain.RunnerKey, h ports.JobHandle, artifactName ...string) {
	if s.cfg.StorageRoot == "" || h.JobName == "" {
		return
	}
	if _, ok := s.exec.(followLogsExecutor); !ok {
		return
	}
	logsDir := filepath.Join(s.runnerDir(k.TaskID, k.AttemptNo, k.Seq, artifactName...), "logs")
	if err := os.MkdirAll(logsDir, 0o770); err != nil {
		s.logf("orchestrator: WARN runner_live_logs_setup %s job %s: %v", k.ID(), h.JobName, err)
		return
	}
	// The follower must outlive the dispatch tick/request context; it is
	// cancelled by terminal capture or stopRunnerLogFollowers on shutdown.
	fctx, cancel := context.WithCancel(context.Background())
	f := &runnerLogFollower{
		cancel: cancel, terminal: make(chan struct{}), done: make(chan struct{}), logsDir: logsDir,
	}
	s.logMu.Lock()
	if s.runnerLogs == nil {
		s.runnerLogs = make(map[string]*runnerLogFollower)
	}
	if prev := s.runnerLogs[h.JobName]; prev != nil {
		// Duplicate launch of the same job handle (replay): keep the existing
		// follower, don't truncate/duplicate stdout.log.
		s.logMu.Unlock()
		cancel()
		return
	}
	s.runnerLogs[h.JobName] = f
	s.logMu.Unlock()

	s.logWG.Add(1)
	go func() {
		defer s.logWG.Done()
		defer close(f.done)
		defer cancel()
		f.run(fctx, s, k, h)
	}()
}

func (f *runnerLogFollower) run(ctx context.Context, s *Scheduler, k domain.RunnerKey, h ports.JobHandle) {
	exec, ok := s.exec.(followLogsExecutor)
	if !ok {
		f.setErr(errors.New("executor has no live log capability"))
		return
	}
	var rc io.ReadCloser
	var err error
	backoff := 150 * time.Millisecond
	for {
		rc, err = exec.FollowLogs(ctx, h)
		if err == nil {
			break
		}
		select {
		case <-ctx.Done():
			f.setErr(ctx.Err())
			return
		case <-f.terminal:
			f.setErr(err)
			return
		case <-time.After(backoff):
			if backoff < time.Second {
				backoff *= 2
			}
		}
	}
	defer rc.Close()
	buf := make([]byte, 32*1024)
	var file *os.File
	defer func() {
		if file != nil {
			_ = file.Close()
		}
	}()
	for {
		n, readErr := rc.Read(buf)
		if n > 0 {
			if file == nil {
				// Open lazily only after the guarded stream produced real
				// bytes, so K8s/containerd error text never truncates or
				// replaces an existing valid stdout.log.
				file, err = os.OpenFile(filepath.Join(f.logsDir, AttemptLogFileName), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
				if err != nil {
					f.setErr(err)
					return
				}
			}
			if _, werr := file.Write(buf[:n]); werr != nil {
				f.setErr(werr)
				return
			}
			f.setWrote()
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				f.setErr(nil)
			} else {
				f.setErr(readErr)
			}
			return
		}
	}
}

func (s *Scheduler) getRunnerLogFollower(jobName string) *runnerLogFollower {
	s.logMu.Lock()
	defer s.logMu.Unlock()
	return s.runnerLogs[jobName]
}

func (s *Scheduler) removeRunnerLogFollower(jobName string) {
	s.logMu.Lock()
	delete(s.runnerLogs, jobName)
	s.logMu.Unlock()
}

func (s *Scheduler) stopRunnerLogFollowers() {
	s.logMu.Lock()
	followers := make([]*runnerLogFollower, 0, len(s.runnerLogs))
	for _, f := range s.runnerLogs {
		followers = append(followers, f)
	}
	s.logMu.Unlock()
	for _, f := range followers {
		f.signalTerminal()
		f.cancel()
	}
}
