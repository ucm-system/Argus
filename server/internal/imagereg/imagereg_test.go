package imagereg

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// newTestClient 起一个假 Harbor，返回客户端与关闭函数。
func newTestClient(t *testing.T, h http.HandlerFunc) (*Client, func()) {
	t.Helper()
	return newTestClientWithOptions(t, Options{Username: "robot", Password: "secret"}, h)
}

// newTestClientWithOptions 是带额外 Options 的构造（排除规则等）。
func newTestClientWithOptions(t *testing.T, opts Options, h http.HandlerFunc) (*Client, func()) {
	t.Helper()
	srv := httptest.NewServer(h)
	opts.BaseURL = srv.URL
	opts.Timeout = 5 * time.Second
	c, err := NewClient(opts)
	if err != nil {
		srv.Close()
		t.Fatalf("NewClient: %v", err)
	}
	return c, srv.Close
}

func TestRepositoriesPaginatesFiltersAndDedupes(t *testing.T) {
	var gotAuth string
	var pages []string
	c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		if !strings.HasPrefix(r.URL.Path, "/api/v2.0/repositories") {
			t.Errorf("意外路径 %s", r.URL.Path)
		}
		page := r.URL.Query().Get("page")
		pages = append(pages, page)
		w.Header().Set("Content-Type", "application/json")
		switch page {
		case "1":
			// 第 1 页满页（100 条），其中 2 条命中关键字、1 条重复。
			items := make([]map[string]any, 0, 100)
			items = append(items,
				map[string]any{"name": "flash_stor/vllm-ascend", "description": "推理镜像"},
				map[string]any{"repository_name": "team/base/cuda", "description": ""},
				map[string]any{"name": "flash_stor/vllm-ascend", "description": "重复项"},
			)
			for i := len(items); i < 100; i++ {
				items = append(items, map[string]any{"name": fmt.Sprintf("other/repo-%d", i)})
			}
			_ = json.NewEncoder(w).Encode(items)
		default:
			// 第 2 页不足一页 = 末页。
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"name": "flash_stor/vllm-ascend-dup", "description": ""},
				{"name": "misc/other", "description": ""},
			})
		}
	})
	defer closeFn()

	res, err := c.Repositories(context.Background(), "VLLM", 10)
	if err != nil {
		t.Fatalf("Repositories: %v", err)
	}
	if res.Truncated {
		t.Fatalf("未命中 limit 不应截断")
	}
	if len(res.Repositories) != 2 {
		t.Fatalf("关键字过滤 + 去重后应剩 2 条, got %d: %+v", len(res.Repositories), res.Repositories)
	}
	if res.Repositories[0].Name != "flash_stor/vllm-ascend" || res.Repositories[1].Name != "flash_stor/vllm-ascend-dup" {
		t.Fatalf("结果不符: %+v", res.Repositories)
	}
	if len(pages) != 2 {
		t.Fatalf("应翻两页, got %v", pages)
	}
	if !strings.HasPrefix(gotAuth, "Basic ") {
		t.Fatalf("应带 Basic 凭据, got %q", gotAuth)
	}
}

func TestRepositoriesTruncatesAtLimit(t *testing.T) {
	c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		items := make([]map[string]any, 0, 100)
		for i := 0; i < 100; i++ {
			items = append(items, map[string]any{"name": fmt.Sprintf("p/repo-%d", i)})
		}
		_ = json.NewEncoder(w).Encode(items)
	})
	defer closeFn()

	res, err := c.Repositories(context.Background(), "", 5)
	if err != nil {
		t.Fatalf("Repositories: %v", err)
	}
	if len(res.Repositories) != 5 || !res.Truncated {
		t.Fatalf("命中 limit 应截断: len=%d truncated=%v", len(res.Repositories), res.Truncated)
	}
}

func TestRepositoriesFallsBackToSearch(t *testing.T) {
	var searchHit bool
	c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/v2.0/repositories"):
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"errors":[{"code":"NOT_IMPLEMENTED"}]}`))
		case r.URL.Path == "/api/v2.0/search":
			searchHit = true
			if got := r.URL.Query().Get("q"); got != "vllm" {
				t.Errorf("search q = %q", got)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"repository": []map[string]any{{"name": "flash_stor/vllm-ascend"}},
			})
		default:
			t.Errorf("意外路径 %s", r.URL.Path)
		}
	})
	defer closeFn()

	res, err := c.Repositories(context.Background(), "vllm", 10)
	if err != nil {
		t.Fatalf("应回退 search: %v", err)
	}
	if !searchHit || len(res.Repositories) != 1 || res.Truncated {
		t.Fatalf("search 兜底不符: hit=%v repos=%+v truncated=%v", searchHit, res.Repositories, res.Truncated)
	}
}

// #299：构建缓存仓库（*/cache）默认不进仓库树，且不占 limit 名额。
func TestRepositoriesExcludesBuildCache(t *testing.T) {
	repos := []map[string]any{
		{"name": "ai-dailybuild/ucm-sglang.a2"},
		{"name": "ai-dailybuild/ucm-sglang.a2/cache"},
		{"name": "ai-dailybuild/ucm-vllm/cache"},
		{"name": "flash_stor/vllm-ascend"},
		{"name": "flash_stor/vllm-ascend/cache"},
	}
	c, closeFn := newTestClientWithOptions(t,
		Options{ExcludeRepositories: []string{"*/cache"}},
		func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewEncoder(w).Encode(repos)
		})
	defer closeFn()

	res, err := c.Repositories(context.Background(), "", 10)
	if err != nil {
		t.Fatalf("Repositories: %v", err)
	}
	if len(res.Repositories) != 2 || res.Excluded != 3 {
		t.Fatalf("应剩 2 个真仓库、隐藏 3 个 cache，得到 repos=%+v excluded=%d",
			res.Repositories, res.Excluded)
	}
	if res.Repositories[0].Name != "ai-dailybuild/ucm-sglang.a2" ||
		res.Repositories[1].Name != "flash_stor/vllm-ascend" {
		t.Fatalf("剩余仓库不符: %+v", res.Repositories)
	}
	if res.Truncated {
		t.Fatalf("未命中 limit 不应截断")
	}

	// limit 只数真实仓库：cache 不能把名额吃掉。命中 limit 后不再继续扫描，
	// 所以 excluded 只统计扫描过的 cache（这里 2 个）。
	res, err = c.Repositories(context.Background(), "", 2)
	if err != nil {
		t.Fatalf("Repositories(limit=2): %v", err)
	}
	if len(res.Repositories) != 2 || !res.Truncated || res.Excluded != 2 {
		t.Fatalf("limit=2 应返回 2 个真仓库并截断，得到 %+v", res)
	}

	// 没有排除规则时全部返回。
	all, closeAll := newTestClientWithOptions(t, Options{}, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(repos)
	})
	defer closeAll()
	res, err = all.Repositories(context.Background(), "", 10)
	if err != nil {
		t.Fatalf("Repositories(no exclude): %v", err)
	}
	if len(res.Repositories) != 5 || res.Excluded != 0 {
		t.Fatalf("未配置排除规则时不应过滤，得到 %+v", res)
	}
}

// #299：多级仓库名在 Harbor API 路径里要编码两次（%252F），否则 Harbor 会 404。
func TestTagsDoubleEscapesMultiLevelRepository(t *testing.T) {
	var gotPath string
	c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.EscapedPath()
		_ = json.NewEncoder(w).Encode([]map[string]any{
			{"tags": []map[string]any{{"name": "c07711f5fa7c"}}},
		})
	})
	defer closeFn()

	if _, _, err := c.Tags(context.Background(), "ai-dailybuild/ucm-sglang.a2/cache", 1); err != nil {
		t.Fatalf("Tags: %v", err)
	}
	if !strings.Contains(gotPath, "ucm-sglang.a2%252Fcache") {
		t.Fatalf("多级仓库名应双重编码成 %%252F，实际路径 %s", gotPath)
	}
}

func TestTagsPaginatesAndEscapes(t *testing.T) {
	var gotPath, gotQuery string
	c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.EscapedPath()
		gotQuery = r.URL.RawQuery
		items := make([]map[string]any, 0, pageSize)
		items = append(items, map[string]any{"tags": []map[string]any{{"name": "v1"}, {"name": "v1"}}})
		for i := len(items); i < pageSize; i++ {
			items = append(items, map[string]any{"tags": []map[string]any{{"name": fmt.Sprintf("t%d", i)}}})
		}
		_ = json.NewEncoder(w).Encode(items)
	})
	defer closeFn()

	tags, next, err := c.Tags(context.Background(), "flash_stor/vllm-ascend", 2)
	if err != nil {
		t.Fatalf("Tags: %v", err)
	}
	if next != 3 {
		t.Fatalf("满页应有下一页 3, got %d", next)
	}
	if len(tags) != pageSize || tags[0] != "v1" {
		t.Fatalf("标签去重/数量不符: len=%d first=%q", len(tags), tags[0])
	}
	if !strings.Contains(gotPath, "/api/v2.0/projects/flash_stor/repositories/vllm-ascend/artifacts") {
		t.Fatalf("路径不符: %s", gotPath)
	}
	if !strings.Contains(gotQuery, "with_tag=true") || !strings.Contains(gotQuery, "page=2") {
		t.Fatalf("查询参数不符: %s", gotQuery)
	}
}

// #348：语法校验与 API 共用同一规则；非法镜像名在任何外呼之前就返回 ErrInvalidImage。
func TestTagsRejectsInvalidImageNames(t *testing.T) {
	c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("不该发请求: %s", r.URL.Path)
	})
	defer closeFn()

	for _, image := range []string{
		"", "nginx", "BadName/repo", "p/r:latest", "p/r@sha256:deadbeef",
		"p//r", "/p/r", "p/r/", "p/r.git/Tag",
	} {
		if _, _, err := c.Tags(context.Background(), image, 1); !errors.Is(err, ErrInvalidImage) {
			t.Errorf("镜像名 %q 应被拒绝为 ErrInvalidImage，实际 %v", image, err)
		}
	}
}

func TestTagsMapsStatusToSentinel(t *testing.T) {
	c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"errors":[{"message":"unauthorized"}]}`))
	})
	defer closeFn()

	_, _, err := c.Tags(context.Background(), "p/r", 1)
	if !errors.Is(err, ErrUnauthorized) || strings.Contains(err.Error(), "not found") {
		t.Fatalf("401 应映射 ErrUnauthorized: %v", err)
	}
}

// #348：Harbor 对“项目不存在 / 项目存在但无权限”的 401/403 是刻意不区分的。
// 项目详情 404 才能确定项目不存在；项目详情 403 时用当前账号可见的项目列表确认，
// 列表不可见时只能归为“项目不存在或不可访问”，不能归为凭据错误。
func TestTagsClassifiesMissingProject(t *testing.T) {
	t.Run("project detail 404", func(t *testing.T) {
		c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v2.0/projects/missing/repositories/repo/artifacts":
				w.WriteHeader(http.StatusNotFound)
			case "/api/v2.0/projects/missing":
				w.WriteHeader(http.StatusNotFound)
			default:
				t.Errorf("意外路径 %s", r.URL.Path)
				w.WriteHeader(http.StatusInternalServerError)
			}
		})
		defer closeFn()

		_, _, err := c.Tags(context.Background(), "missing/repo", 1)
		if !errors.Is(err, ErrProjectNotFound) || !errors.Is(err, ErrNotFound) {
			t.Fatalf("项目 404 应归为 ErrProjectNotFound（并兼容 ErrNotFound）: %v", err)
		}
		if errors.Is(err, ErrUnauthorized) || errors.Is(err, ErrForbidden) {
			t.Fatalf("项目不存在不应归为认证/权限错误: %v", err)
		}
	})

	t.Run("Harbor masks missing project as 403", func(t *testing.T) {
		var listQuery string
		c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v2.0/projects/missing/repositories/repo/artifacts":
				w.WriteHeader(http.StatusForbidden)
			case "/api/v2.0/projects/missing":
				w.WriteHeader(http.StatusForbidden)
			case "/api/v2.0/projects":
				listQuery = r.URL.RawQuery
				// Harbor 的 name 查询是模糊匹配：近似项目名不能当成命中了 missing。
				_ = json.NewEncoder(w).Encode([]map[string]any{{"name": "missing-archive"}})
			default:
				t.Errorf("意外路径 %s", r.URL.Path)
				w.WriteHeader(http.StatusInternalServerError)
			}
		})
		defer closeFn()

		_, _, err := c.Tags(context.Background(), "missing/repo", 1)
		if !errors.Is(err, ErrProjectNotAccessible) || !errors.Is(err, ErrNotFound) {
			t.Fatalf("不可见项目应归为 ErrProjectNotAccessible（并兼容 ErrNotFound）: %v", err)
		}
		if errors.Is(err, ErrUnauthorized) || errors.Is(err, ErrForbidden) {
			t.Fatalf("不可见项目不应归为认证/权限错误: %v", err)
		}
		if !strings.Contains(listQuery, "name=missing") {
			t.Fatalf("应以 name=missing 查询可见项目，实际 query=%q", listQuery)
		}
	})
}

// #348：项目存在时，仓库详情 404 或 artifacts 200+[] 都必须报仓库不存在，
// 不能把缺失仓库当成“可用且没有标签”。
func TestTagsClassifiesMissingRepository(t *testing.T) {
	t.Run("artifacts 404", func(t *testing.T) {
		c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v2.0/projects/existing/repositories/does-not-exist/artifacts":
				w.WriteHeader(http.StatusNotFound)
			case "/api/v2.0/projects/existing":
				_ = json.NewEncoder(w).Encode(map[string]any{"name": "existing"})
			default:
				t.Errorf("意外路径 %s", r.URL.Path)
				w.WriteHeader(http.StatusInternalServerError)
			}
		})
		defer closeFn()

		_, _, err := c.Tags(context.Background(), "existing/does-not-exist", 1)
		if !errors.Is(err, ErrRepositoryNotFound) || !errors.Is(err, ErrNotFound) {
			t.Fatalf("项目存在、仓库 404 应归为 ErrRepositoryNotFound: %v", err)
		}
		if errors.Is(err, ErrProjectNotFound) || errors.Is(err, ErrUnauthorized) || errors.Is(err, ErrForbidden) {
			t.Fatalf("仓库不存在不应归为项目/认证错误: %v", err)
		}
	})

	t.Run("artifacts 200 empty but repository detail 404", func(t *testing.T) {
		c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v2.0/projects/existing/repositories/does-not-exist/artifacts":
				_ = json.NewEncoder(w).Encode([]map[string]any{})
			case "/api/v2.0/projects/existing":
				_ = json.NewEncoder(w).Encode(map[string]any{"name": "existing"})
			case "/api/v2.0/projects/existing/repositories/does-not-exist":
				w.WriteHeader(http.StatusNotFound)
			default:
				t.Errorf("意外路径 %s", r.URL.Path)
				w.WriteHeader(http.StatusInternalServerError)
			}
		})
		defer closeFn()

		tags, next, err := c.Tags(context.Background(), "existing/does-not-exist", 1)
		if !errors.Is(err, ErrRepositoryNotFound) || !errors.Is(err, ErrNotFound) {
			t.Fatalf("空 artifacts 但仓库不存在应归为 ErrRepositoryNotFound: tags=%v next=%d err=%v", tags, next, err)
		}
		if errors.Is(err, ErrUnauthorized) || errors.Is(err, ErrForbidden) {
			t.Fatalf("仓库不存在不应归为认证/权限错误: %v", err)
		}
	})

	// issue #348：部分 Harbor/账号组合把“项目存在、仓库不存在”掩码成 401/403
	// （项目详情 200 或项目在可见列表里）；只有仓库元数据 404 才能确定为仓库不存在。
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		name := "artifacts 401 masked missing repo"
		if status == http.StatusForbidden {
			name = "artifacts 403 masked missing repo"
		}
		t.Run(name, func(t *testing.T) {
			c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v2.0/projects/existing/repositories/does-not-exist/artifacts":
					w.WriteHeader(status)
				case "/api/v2.0/projects/existing/repositories/does-not-exist":
					w.WriteHeader(http.StatusNotFound)
				case "/api/v2.0/projects/existing":
					_ = json.NewEncoder(w).Encode(map[string]any{"name": "existing"})
				default:
					t.Errorf("意外路径 %s", r.URL.Path)
					w.WriteHeader(http.StatusInternalServerError)
				}
			})
			defer closeFn()

			_, _, err := c.Tags(context.Background(), "existing/does-not-exist", 1)
			if !errors.Is(err, ErrRepositoryNotFound) || !errors.Is(err, ErrNotFound) {
				t.Fatalf("项目存在、仓库详情 404（artifacts=%d）应归为 ErrRepositoryNotFound: %v", status, err)
			}
			if errors.Is(err, ErrUnauthorized) || errors.Is(err, ErrForbidden) || errors.Is(err, ErrProjectNotFound) {
				t.Fatalf("不得归为认证/权限/项目错误: %v", err)
			}
		})
	}
}

// #348：合法仓库没有标签时，必须由仓库元数据 200 确认存在后才返回 available=true 的空标签。
func TestTagsConfirmsEmptyTagsForExistingRepository(t *testing.T) {
	var detailPath string
	c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/artifacts"):
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		case strings.Contains(r.URL.EscapedPath(), "/repositories/"):
			detailPath = r.URL.EscapedPath()
			_ = json.NewEncoder(w).Encode(map[string]any{"name": "existing/repo/cache"})
		default:
			t.Errorf("意外路径 %s", r.URL.Path)
			w.WriteHeader(http.StatusInternalServerError)
		}
	})
	defer closeFn()

	tags, next, err := c.Tags(context.Background(), "existing/repo/cache", 1)
	if err != nil {
		t.Fatalf("合法空仓库应成功: %v", err)
	}
	if len(tags) != 0 || next != 0 {
		t.Fatalf("空标签页应为 tags=[] next=0，实际 tags=%v next=%d", tags, next)
	}
	if !strings.Contains(detailPath, "/projects/existing/repositories/repo%252Fcache") {
		t.Fatalf("仓库详情路径应双重编码多级仓库名，实际 %s", detailPath)
	}
}

// #348：项目存在但当前账号无权限读取 artifacts 时归为 forbidden（API 层 reason=auth_failed
// 但文案指向账号授权，而不是凭据无效）。
func TestTagsClassifiesPermissionDenied(t *testing.T) {
	for _, listed := range []bool{true, false} {
		name := "project readable"
		if !listed {
			name = "project detail 403 but listed"
		}
		t.Run(name, func(t *testing.T) {
			c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v2.0/projects/private/repositories/repo/artifacts":
					w.WriteHeader(http.StatusForbidden)
				case "/api/v2.0/projects/private/repositories/repo":
					// 仓库确实存在 → 403 是真正的无权限，不能误判成仓库不存在。
					_ = json.NewEncoder(w).Encode(map[string]any{"name": "private/repo"})
				case "/api/v2.0/projects/private":
					if listed {
						_ = json.NewEncoder(w).Encode(map[string]any{"name": "private"})
					} else {
						w.WriteHeader(http.StatusForbidden)
					}
				case "/api/v2.0/projects":
					_ = json.NewEncoder(w).Encode([]map[string]any{{"name": "private"}})
				default:
					t.Errorf("意外路径 %s", r.URL.Path)
					w.WriteHeader(http.StatusInternalServerError)
				}
			})
			defer closeFn()

			_, _, err := c.Tags(context.Background(), "private/repo", 1)
			if !errors.Is(err, ErrForbidden) {
				t.Fatalf("权限不足应归为 ErrForbidden: %v", err)
			}
			if errors.Is(err, ErrUnauthorized) || errors.Is(err, ErrNotFound) {
				t.Fatalf("权限不足不应归为认证失败或不存在: %v", err)
			}
		})
	}
}

// #348 评审：项目可确认（详情 200 或 403 但命中可见项目列表）时，artifacts 与仓库元数据
// 仍可能同时被 Harbor RBAC 掩码为 401/403（公开项目的匿名策略通常没有 Repository Read）。
// 此时既不能确定仓库存在（不能报 auth_failed 让用户查凭据），也不能编造仓库不存在；
// 归为 ErrRepositoryNotAccessible（not_found 的不确定文案），且元数据只探测一次。
func TestTagsRepositoryMetadataMaskedAs401Or403(t *testing.T) {
	for _, projectReadable := range []bool{true, false} {
		for _, artifactsStatus := range []int{http.StatusUnauthorized, http.StatusForbidden} {
			for _, metaStatus := range []int{http.StatusUnauthorized, http.StatusForbidden} {
				name := fmt.Sprintf("projectReadable=%v artifacts=%d metadata=%d", projectReadable, artifactsStatus, metaStatus)
				t.Run(name, func(t *testing.T) {
					metaCalls := 0
					c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
						switch r.URL.Path {
						case "/api/v2.0/projects/private/repositories/repo/artifacts":
							w.WriteHeader(artifactsStatus)
						case "/api/v2.0/projects/private/repositories/repo":
							metaCalls++
							w.WriteHeader(metaStatus)
						case "/api/v2.0/projects/private":
							if projectReadable {
								_ = json.NewEncoder(w).Encode(map[string]any{"name": "private"})
							} else {
								w.WriteHeader(http.StatusForbidden)
							}
						case "/api/v2.0/projects":
							_ = json.NewEncoder(w).Encode([]map[string]any{{"name": "private"}})
						default:
							t.Errorf("意外路径 %s", r.URL.Path)
							w.WriteHeader(http.StatusInternalServerError)
						}
					})
					defer closeFn()

					_, _, err := c.Tags(context.Background(), "private/repo", 1)
					if !errors.Is(err, ErrRepositoryNotAccessible) || !errors.Is(err, ErrNotFound) {
						t.Fatalf("掩码的仓库元数据应归为 ErrRepositoryNotAccessible（并兼容 ErrNotFound）: %v", err)
					}
					if errors.Is(err, ErrUnauthorized) || errors.Is(err, ErrForbidden) || errors.Is(err, ErrProjectNotFound) {
						t.Fatalf("不得归为认证/权限/项目不存在错误: %v", err)
					}
					if metaCalls != 1 {
						t.Fatalf("仓库元数据应只探测一次，实际 %d 次", metaCalls)
					}
				})
			}
		}
	}

	t.Run("empty artifacts + metadata 403 reuses probe", func(t *testing.T) {
		metaCalls := 0
		c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v2.0/projects/private/repositories/repo/artifacts":
				_ = json.NewEncoder(w).Encode([]map[string]any{})
			case "/api/v2.0/projects/private/repositories/repo":
				metaCalls++
				w.WriteHeader(http.StatusForbidden)
			case "/api/v2.0/projects/private":
				_ = json.NewEncoder(w).Encode(map[string]any{"name": "private"})
			default:
				t.Errorf("意外路径 %s", r.URL.Path)
				w.WriteHeader(http.StatusInternalServerError)
			}
		})
		defer closeFn()
		_, _, err := c.Tags(context.Background(), "private/repo", 1)
		if !errors.Is(err, ErrRepositoryNotAccessible) || errors.Is(err, ErrForbidden) {
			t.Fatalf("空 artifacts 但仓库元数据无权读取应归为不确定的仓库不可访问: %v", err)
		}
		if metaCalls != 1 {
			t.Fatalf("仓库元数据应复用 requireRepository 的探测，实际 %d 次", metaCalls)
		}
	})
}

// 未配置凭据（匿名）时，Harbor 对缺失项目/私有项目都回 401；不能把它说成“配置的凭据无效”。
func TestTagsAnonymousUnauthorizedIsNotAccessible(t *testing.T) {
	c, closeFn := newTestClientWithOptions(t, Options{}, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v2.0/projects/missing/repositories/repo/artifacts",
			"/api/v2.0/projects/missing":
			w.WriteHeader(http.StatusUnauthorized)
		case "/api/v2.0/projects":
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		default:
			t.Errorf("意外路径 %s", r.URL.Path)
			w.WriteHeader(http.StatusInternalServerError)
		}
	})
	defer closeFn()

	_, _, err := c.Tags(context.Background(), "missing/repo", 1)
	if !errors.Is(err, ErrProjectNotAccessible) || !errors.Is(err, ErrNotFound) {
		t.Fatalf("匿名 401 且项目不可见应归为 ErrProjectNotAccessible: %v", err)
	}
	if errors.Is(err, ErrUnauthorized) {
		t.Fatalf("未配置凭据时不应归为凭据无效: %v", err)
	}
}

func TestBuildRepositoryTreeNestsAndSorts(t *testing.T) {
	nodes := BuildRepositoryTree([]Repository{
		{Name: "team/base/cuda"},
		{Name: "flash_stor/vllm-ascend"},
		{Name: "team/base/cuda"}, // 重复
		{Name: "  "},             // 空名忽略
	})
	if len(nodes) != 2 {
		t.Fatalf("顶层应 2 个节点, got %d: %+v", len(nodes), nodes)
	}
	// 排序按 key：flash_stor < team
	if nodes[0].Key != "flash_stor" || nodes[0].Type != NodeNamespace || nodes[0].IsLeaf {
		t.Fatalf("首节点应为 namespace: %+v", nodes[0])
	}
	leaf := nodes[0].Children[0]
	if !leaf.IsLeaf || leaf.Type != NodeImage || leaf.Image != "flash_stor/vllm-ascend" {
		t.Fatalf("叶子不符: %+v", leaf)
	}
	team := nodes[1]
	if team.Key != "team" || len(team.Children) != 1 {
		t.Fatalf("team 目录不符: %+v", team)
	}
	base := team.Children[0]
	if base.Key != "team/base" || len(base.Children) != 1 {
		t.Fatalf("嵌套目录不符: %+v", base)
	}
	if base.Children[0].Image != "team/base/cuda" {
		t.Fatalf("三层镜像叶子不符: %+v", base.Children[0])
	}
}

// #299（参考 Genet）：一个仓库名同时是其他仓库路径的前缀时，该节点仍必须
// type=image 可选，不能退化成不可点的 namespace。
func TestBuildRepositoryTreePrefixRepoStaysSelectable(t *testing.T) {
	nodes := BuildRepositoryTree([]Repository{
		{Name: "ai-dailybuild/ucm-sglang.a2"},
		{Name: "ai-dailybuild/ucm-sglang.a2/cache"},
	})
	if len(nodes) != 1 || nodes[0].Key != "ai-dailybuild" {
		t.Fatalf("顶层应只有 project 节点: %+v", nodes)
	}
	img := nodes[0].Children[0]
	if img.Type != NodeImage || img.Image != "ai-dailybuild/ucm-sglang.a2" {
		t.Fatalf("前缀仓库应保持 type=image/image=完整名，得到 %+v", img)
	}
	if img.IsLeaf {
		t.Fatalf("有子仓库时 is_leaf 应为 false: %+v", img)
	}
	if len(img.Children) != 1 || img.Children[0].Image != "ai-dailybuild/ucm-sglang.a2/cache" {
		t.Fatalf("应保留 cache 子仓库: %+v", img.Children)
	}
}

func TestCatalogCachesAndSingleFlights(t *testing.T) {
	var hits int
	c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		hits++
		_ = json.NewEncoder(w).Encode([]map[string]any{{"name": "p/r"}})
	})
	defer closeFn()

	cat := NewCatalog(c, time.Minute, nil)
	for i := 0; i < 3; i++ {
		res, err := cat.Tree(context.Background(), "", 10)
		if err != nil {
			t.Fatalf("Tree: %v", err)
		}
		if res.Total != 1 || len(res.Nodes) != 1 {
			t.Fatalf("结果不符: %+v", res)
		}
	}
	if hits != 1 {
		t.Fatalf("TTL 内应只打一次 Harbor, hits=%d", hits)
	}

	// TTL 过期后重新打。
	cat.now = func() time.Time { return time.Now().Add(2 * time.Minute) }
	if _, err := cat.Tree(context.Background(), "", 10); err != nil {
		t.Fatalf("Tree(过期): %v", err)
	}
	if hits != 2 {
		t.Fatalf("TTL 过期应重打, hits=%d", hits)
	}
}

func TestCatalogDoesNotCacheFailures(t *testing.T) {
	var hits int
	c, closeFn := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		hits++
		if hits == 1 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_ = json.NewEncoder(w).Encode([]map[string]any{{"name": "p/r"}})
	})
	defer closeFn()

	cat := NewCatalog(c, time.Minute, nil)
	if _, err := cat.Tree(context.Background(), "", 10); err == nil {
		t.Fatalf("首次应失败")
	}
	res, err := cat.Tree(context.Background(), "", 10)
	if err != nil {
		t.Fatalf("失败不应缓存: %v", err)
	}
	if res.Total != 1 || hits != 2 {
		t.Fatalf("重试不符: res=%+v hits=%d", res, hits)
	}
}
