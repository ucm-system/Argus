package api

// 镜像目录（GET /api/v1/images、GET /api/v1/images/tags）：提交页镜像选择器的数据源（D-90）。
//
// 语义（07 §5.9）：
//   - 数据来自 argusd 直连的 Harbor（imagereg 包）；凭据只在服务端（env / K8s Secret），
//     绝不回浏览器、也不进平台的 `secrets` 表（§12.4）；
//   - **降级即数据**：未配置 / 鉴权失败 / TLS / 不可达 / 上游错误一律 200 `available:false`
//     + `reason`。镜像选择器是**增强**不是依赖，拿不到列表就退回手填，绝不挡提交；
//   - 平台不校验镜像存在性、不解释镜像内容（§10.4：引用对平台是不透明字符串）。

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/ucm-system/testplane/server/internal/imagereg"
)

// ImageCatalog 是镜像目录数据源（实现：imagereg.Catalog）。
type ImageCatalog interface {
	// Tree 列出仓库树；keyword 为空 = 不过滤；limit ≤ 0 由实现取默认。
	Tree(ctx context.Context, keyword string, limit int) (imagereg.TreeResult, error)
	// Tags 列出某镜像（`project/repository`）某一页标签。
	Tags(ctx context.Context, image string, page int) (imagereg.TagsResult, error)
	// Host 是配置里的 registry host（scheme://host，不含凭据），供前端展示来源。
	Host() string
}

// 镜像目录的 limit 边界：缺省 200，上限 1000（一次请求最多扫 20 页 × 100 条）。
const (
	imageTreeDefaultLimit = 200
	imageTreeMaxLimit     = 1000
)

// validImageName 约束 /images/tags 的 image 参数为 Harbor 仓库名（project/repository，
// 可含多级路径；不含 registry host、tag 或 digest）。非法语法在进入代理前直接 400（#348）。
// 规则与 imagereg.Tags 共用，避免 API 放行后客户端又拒绝的裂缝。
func validImageName(image string) bool {
	return imagereg.ValidImageName(image)
}

// handleListImages 是 GET /api/v1/images?keyword=&limit=（viewer+）。
func (s *Server) handleListImages(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if s.imageCatalog == nil {
		writeJSON(w, http.StatusOK, imagesUnavailable("registry_not_configured",
			"控制面未配置镜像仓（AG_HARBOR_URL 为空），镜像字段退回手填"))
		return
	}
	q := r.URL.Query()
	keyword := strings.TrimSpace(q.Get("keyword"))
	limit := imageTreeDefaultLimit
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			s.rejectValidation(w, r, "list_images", "image_tree", "",
				"?limit= 必须是正整数", map[string]any{"field": "limit", "value": raw})
			return
		}
		if n > imageTreeMaxLimit {
			s.rejectValidation(w, r, "list_images", "image_tree", "",
				"?limit= 超过上限 "+strconv.Itoa(imageTreeMaxLimit)+"（请用 keyword 收窄）",
				map[string]any{"field": "limit", "value": raw, "max": imageTreeMaxLimit})
			return
		}
		limit = n
	}

	res, err := s.imageCatalog.Tree(ctx, keyword, limit)
	if err != nil {
		reason, message := classifyImageError(err)
		s.logger.Warn("镜像目录列举失败（选择器降级为手填）",
			"err", err, "reason", reason, "keyword", keyword, "limit", limit)
		writeJSON(w, http.StatusOK, imagesUnavailable(reason, message))
		return
	}
	if res.Nodes == nil {
		res.Nodes = []imagereg.Node{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"available":      true,
		"registry":       s.imageCatalog.Host(),
		"nodes":          res.Nodes,
		"total":          res.Total,
		"limit":          res.Limit,
		"truncated":      res.Truncated,
		"excluded_count": res.Excluded,
		"probed_at":      res.ProbedAt,
	})
}

// handleListImageTags 是 GET /api/v1/images/tags?image=project/repo&page=（viewer+）。
func (s *Server) handleListImageTags(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	image := strings.TrimSpace(q.Get("image"))
	if image == "" {
		s.rejectValidation(w, r, "list_image_tags", "image_tags", "",
			"缺少 ?image=：需要 project/repository 形态的镜像名", map[string]any{"field": "image"})
		return
	}
	if !validImageName(image) {
		s.rejectValidation(w, r, "list_image_tags", "image_tags", image,
			"image 必须是 project/repository 形态的仓库名（小写字母/数字/._-，不含 registry host、tag 或 digest）",
			map[string]any{"field": "image", "value": image})
		return
	}
	page := 1
	if raw := strings.TrimSpace(q.Get("page")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			s.rejectValidation(w, r, "list_image_tags", "image_tags", image,
				"?page= 必须是正整数", map[string]any{"field": "page", "value": raw})
			return
		}
		page = n
	}
	if s.imageCatalog == nil {
		writeJSON(w, http.StatusOK, imagesUnavailable("registry_not_configured",
			"控制面未配置镜像仓（AG_HARBOR_URL 为空），镜像字段退回手填"))
		return
	}

	res, err := s.imageCatalog.Tags(ctx, image, page)
	if err != nil {
		reason, message := classifyImageError(err)
		s.logger.Warn("镜像标签列举失败（选择器降级为手填）",
			"err", err, "reason", reason, "image", image, "page", page)
		writeJSON(w, http.StatusOK, imagesUnavailable(reason, message))
		return
	}
	if res.Tags == nil {
		res.Tags = []string{}
	}
	body := map[string]any{
		"available": true,
		"registry":  s.imageCatalog.Host(),
		"image":     image,
		"page":      page,
		"tags":      res.Tags,
		"probed_at": res.ProbedAt,
	}
	if res.NextPage > 0 {
		body["next_page"] = res.NextPage
	}
	writeJSON(w, http.StatusOK, body)
}

// imagesUnavailable 组一个 available:false 的应答（reason + 人类可读说明）。
func imagesUnavailable(reason, message string) map[string]any {
	return map[string]any{
		"available": false,
		"reason":    reason,
		"message":   message,
	}
}

// classifyImageError 把 imagereg 的错误哨兵映射成 reason 枚举 + 面向用户的说明。
// 认证失败与权限不足分开措辞（不把 403 无权限说成凭据无效）；not_found 区分项目/
// 仓库（Harbor 隐藏私有项目时说明两种可能）；不回显上游响应体里的任何片段。
func classifyImageError(err error) (reason, message string) {
	switch {
	case errors.Is(err, imagereg.ErrProjectNotFound):
		return "not_found", "镜像项目不存在（请确认 image 的 project 名称）"
	case errors.Is(err, imagereg.ErrProjectNotAccessible):
		return "not_found", "镜像项目不存在或当前账号无权访问（请确认 project 名称与账号的项目授权）"
	case errors.Is(err, imagereg.ErrRepositoryNotFound):
		return "not_found", "镜像仓库不存在（请确认 image 的 project/repository 名称）"
	case errors.Is(err, imagereg.ErrRepositoryNotAccessible):
		return "not_found", "镜像仓库不存在或当前账号无权访问（请确认 project/repository 名称与账号的项目授权）"
	case errors.Is(err, imagereg.ErrNotFound):
		return "not_found", "镜像项目或仓库不存在（请确认 image 的 project/repository 名称）"
	case errors.Is(err, imagereg.ErrForbidden):
		return "auth_failed", "镜像仓账号无权访问该镜像项目或仓库（请管理员授予项目读取权限）"
	case errors.Is(err, imagereg.ErrUnauthorized):
		return "auth_failed", "镜像仓认证失败（请检查 AG_HARBOR_USERNAME / AG_HARBOR_PASSWORD 是否配置且有效）"
	case errors.Is(err, imagereg.ErrTLS):
		return "tls_error", "镜像仓 TLS 证书校验失败（自签证书请配 AG_HARBOR_CA_FILE）"
	case errors.Is(err, imagereg.ErrTimeout), errors.Is(err, imagereg.ErrNetwork):
		return "unreachable", "镜像仓不可达或超时（检查 AG_HARBOR_URL 与网络策略）"
	case errors.Is(err, imagereg.ErrUpstream), errors.Is(err, imagereg.ErrBadResponse):
		return "upstream_error", "镜像仓返回异常响应（详情看控制面日志）"
	default:
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return "unreachable", "请求已取消或超时"
		}
		return "upstream_error", "镜像仓调用失败（详情看控制面日志）"
	}
}
