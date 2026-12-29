//go:build !unix

package orchestrator

import "io/fs"

// fileID 在非 Unix 平台没有 inode 信息：不去重硬链接（Windows 开发机；生产为 Linux）。
type fileID struct{}

func fileIDOf(info fs.FileInfo) (fileID, bool) { return fileID{}, false }
