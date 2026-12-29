//go:build unix

package orchestrator

import (
	"io/fs"
	"syscall"
)

// fileID 标识同一个 inode（硬链接去重用）。
type fileID struct{ dev, ino uint64 }

func fileIDOf(info fs.FileInfo) (fileID, bool) {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return fileID{}, false
	}
	return fileID{dev: uint64(st.Dev), ino: uint64(st.Ino)}, true
}
