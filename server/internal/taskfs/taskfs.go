// Package taskfs 是控制面读取 Runner 可写目录（<storage-root>/<task_id>/…）的唯一文件访问层。
//
// Runner 在共享产物卷上可以写任意文件，包括 symlink、FIFO。控制面若直接 os.Open 这些
// 路径，Runner 用一个指向 /var/run/secrets/kubernetes.io/serviceaccount/token 的链接就能
// 让文件接口把控制面凭据原样返回给 viewer（2026-12 审计 P1-01）。本包三层防护：
//
//   - 词法校验：拒绝绝对路径、盘符、`..` / `.` / 空段、NUL（与 API 契约一致，调用方据此回 400）；
//   - os.Root：按目录 fd 逐段 openat 解析，symlink 只能落在 Task 目录内；指向目录外
//     （控制面文件、其它 Task）的链接直接失败。没有「EvalSymlinks 之后再 open」的 TOCTOU 窗口；
//   - 只返回普通文件：目录、FIFO、设备、socket 一律拒绝。打开时带 O_NONBLOCK，
//     Runner 造出来的 FIFO 不会把处理协程挂死。
//
// 调用方只需 Open(storageRoot, taskID) 一次并 defer Close；路径既可传 Task 相对路径，
// 也可传已经拼好的 Task 目录内绝对路径。
package taskfs

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
)

var (
	// ErrInvalidPath：路径词法非法（绝对路径、盘符、`..`、空段、NUL）或根本不在 Task 目录下。
	ErrInvalidPath = errors.New("taskfs: 路径非法")
	// ErrEscapes：symlink 把路径带出了 Task 目录。属于安全事件，调用方应记日志并拒绝。
	ErrEscapes = errors.New("taskfs: 路径经符号链接指向 Task 目录之外")
	// ErrNotRegular：目标不是普通文件（目录、FIFO、设备、socket）。
	ErrNotRegular = errors.New("taskfs: 目标不是普通文件")
	// ErrClosed：FS 已 Close，或调用方拿到的是 nil（测试里漏传时直接失败，不回落到 os.Open）。
	ErrClosed = errors.New("taskfs: FS 已关闭")
)

// FS 把文件访问限制在 <storage-root>/<task_id>/ 目录树内。零值不可用，须经 Open。
type FS struct {
	storage *os.Root
	task    *os.Root
	dir     string // <storage-root>/<task_id>，用于把绝对路径换算回相对路径
}

// Open 打开 Task 目录的安全访问句柄。Task 目录不存在时返回 fs.ErrNotExist。
func Open(storageRoot, taskID string) (*FS, error) {
	storageRoot = filepath.Clean(storageRoot)
	if storageRoot == "." || storageRoot == string(filepath.Separator) {
		return nil, fmt.Errorf("%w: storage root 不能为空或文件系统根", ErrInvalidPath)
	}
	if _, err := ValidateRel(taskID); err != nil {
		return nil, err
	}
	// 先以 storage root 为界再进入 <task_id>：Task 目录本身若被换成指向别处的 symlink 也进不去。
	storage, err := os.OpenRoot(storageRoot)
	if err != nil {
		return nil, err
	}
	task, err := storage.OpenRoot(taskID)
	if err != nil {
		_ = storage.Close()
		return nil, err
	}
	return &FS{storage: storage, task: task, dir: filepath.Join(storageRoot, taskID)}, nil
}

// Close 释放目录句柄。之后所有方法返回 ErrClosed。
func (f *FS) Close() error {
	if f == nil {
		return nil
	}
	taskErr := f.task.Close()
	storageErr := f.storage.Close()
	// 置空后 resolve 统一回 ErrClosed，而不是把 os.Root 的 "file already closed" 漏给调用方。
	f.task, f.storage = nil, nil
	if taskErr != nil {
		return taskErr
	}
	return storageErr
}

// Open 打开 Task 目录内的普通文件，返回文件句柄与其 FileInfo（已确认 IsRegular）。
// p 可以是 Task 相对路径（/ 分隔），也可以是 Task 目录内的绝对路径。
func (f *FS) Open(p string) (*os.File, os.FileInfo, error) {
	rel, err := f.resolve(p)
	if err != nil {
		return nil, nil, err
	}
	// O_NONBLOCK：对普通文件无影响；对 FIFO 则 open 立即返回而不是等一个永远不会出现的写端，
	// 随后 Stat 判定非普通文件即关闭拒绝。
	fh, err := f.task.OpenFile(filepath.FromSlash(rel), os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, normalize(err)
	}
	info, err := fh.Stat()
	if err != nil {
		_ = fh.Close()
		return nil, nil, normalize(err)
	}
	if !info.Mode().IsRegular() {
		_ = fh.Close()
		return nil, nil, fmt.Errorf("%w: %s (%s)", ErrNotRegular, rel, info.Mode().Type())
	}
	return fh, info, nil
}

// Stat 返回 Task 目录内路径的信息（跟随 Task 目录内的 symlink；拒绝逃逸链接）。
// 不要求目标是普通文件，调用方按需判断 IsDir / IsRegular。
func (f *FS) Stat(p string) (os.FileInfo, error) {
	rel, err := f.resolve(p)
	if err != nil {
		return nil, err
	}
	info, err := f.task.Stat(filepath.FromSlash(rel))
	if err != nil {
		return nil, normalize(err)
	}
	return info, nil
}

// ReadFile 读取 Task 目录内的普通文件全部内容（经 Open，同样的三层防护）。
func (f *FS) ReadFile(p string) ([]byte, error) {
	fh, _, err := f.Open(p)
	if err != nil {
		return nil, err
	}
	defer func() { _ = fh.Close() }()
	return io.ReadAll(fh)
}

// resolve 把相对 / 绝对路径统一成校验过的 Task 相对路径。
func (f *FS) resolve(p string) (string, error) {
	if f == nil || f.task == nil {
		return "", ErrClosed
	}
	if filepath.IsAbs(p) {
		rel, err := filepath.Rel(f.dir, p)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) ||
			filepath.IsAbs(rel) {
			return "", fmt.Errorf("%w: 不在 Task 目录内", ErrInvalidPath)
		}
		p = filepath.ToSlash(rel)
	}
	return ValidateRel(p)
}

// ValidateRel 校验 Task 相对路径的词法合法性，返回规范化后的路径（去首尾空白、统一为 / 分隔）。
// 拒绝绝对路径、盘符、`..` / `.` / 空段、NUL。与 API 契约（getTaskFile）一致：不依赖
// Clean 之后是否仍在目录内，任何 `..` 一律拒绝。
func ValidateRel(rel string) (string, error) {
	rel = strings.TrimSpace(rel)
	if rel == "" || strings.ContainsRune(rel, 0) {
		return "", fmt.Errorf("%w: 空路径或包含 NUL", ErrInvalidPath)
	}
	norm := strings.ReplaceAll(rel, "\\", "/")
	if strings.HasPrefix(norm, "/") {
		return "", fmt.Errorf("%w: 绝对路径", ErrInvalidPath)
	}
	if len(norm) >= 2 && norm[1] == ':' {
		return "", fmt.Errorf("%w: 盘符", ErrInvalidPath)
	}
	if strings.Contains(norm, "//") {
		return "", fmt.Errorf("%w: 空段", ErrInvalidPath)
	}
	for _, seg := range strings.Split(norm, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: 非法路径段 %q", ErrInvalidPath, seg)
		}
	}
	clean := path.Clean(norm)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", fmt.Errorf("%w: 指向 Task 目录之外", ErrInvalidPath)
	}
	return clean, nil
}

// normalize 把 os.Root 的错误归类：不存在原样透出（调用方按 404 处理）；
// 逃逸 / symlink 过多归为 ErrEscapes；其余（权限、句柄耗尽等）原样透出。
func normalize(err error) error {
	if err == nil || errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if errors.Is(err, syscall.ELOOP) || strings.Contains(err.Error(), "path escapes from parent") {
		return fmt.Errorf("%w: %w", ErrEscapes, err)
	}
	return err
}

// IsEscapes 报告 err 是否为「symlink 逃逸 Task 目录」。
func IsEscapes(err error) bool { return errors.Is(err, ErrEscapes) }
