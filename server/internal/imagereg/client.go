// Package imagereg 是镜像仓库（Harbor）的**只读**客户端与目录缓存（D-90）。
//
// 它服务 Web 提交页的镜像选择器：`GET /api/v1/images`（仓库树）与
// `GET /api/v1/images/tags`（标签分页）。边界：
//   - **只读**：只列仓库与标签，不推不拉不删；平台不托管镜像、不校验镜像存在性；
//   - **凭据只在服务端**：Basic auth（robot account 或用户名密码）由 argusd 从 env /
//     K8s Secret 注入，绝不经浏览器、也不进平台的 `secrets` 表（§12.4 红线）；
//   - **降级即数据**：未配置 / 鉴权失败 / TLS / 不可达 / 上游错误一律由 API 层回
//     200 + `available:false` + `reason`，前端退回手填，绝不挡提交。
//
// Harbor API（v2.0）：
//   - 仓库列表  GET /api/v2.0/repositories?page=&page_size=
//   - 标签列表  GET /api/v2.0/projects/{project}/repositories/{repo}/artifacts?with_tag=true&q=tags=*
//   - 兜底搜索  GET /api/v2.0/search?q=（老版本全局仓库接口不可用且给了关键字时）
package imagereg

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// 错误分类（必须可 errors.Is 断言；API 层据此映射 available:false 的 reason）。
var (
	ErrInvalidImage = errors.New("imagereg: 镜像名需要是合法的 project/repository")
	ErrUnauthorized = errors.New("imagereg: unauthorized (401)")
	ErrForbidden    = errors.New("imagereg: forbidden (403)")
	ErrNotFound     = errors.New("imagereg: not found (404)")
	ErrTLS          = errors.New("imagereg: TLS 证书校验失败")
	ErrTimeout      = errors.New("imagereg: 请求超时")
	ErrNetwork      = errors.New("imagereg: 网络错误")
	ErrUpstream     = errors.New("imagereg: 上游错误 (5xx)")
	ErrBadResponse  = errors.New("imagereg: 响应异常")
)

// 更细的 not_found 分类：Harbor 对“项目不存在 / 项目无权限 / 仓库不存在”给的
// 状态码会随凭据权限与 Harbor 版本变化，调用方用这些哨兵给用户更准确的说明。
// 这些哨兵都包装 ErrNotFound，保持 errors.Is(err, ErrNotFound) 的兼容性。
var (
	ErrProjectNotFound      = fmt.Errorf("%w: project not found", ErrNotFound)
	ErrProjectNotAccessible = fmt.Errorf("%w: project not found or not accessible", ErrNotFound)
	ErrRepositoryNotFound   = fmt.Errorf("%w: repository not found", ErrNotFound)
	// ErrRepositoryNotAccessible：项目可确认，但 artifacts 与仓库元数据都被 Harbor 掩码为
	// 401/403，无法判定“仓库不存在”还是“当前账号无权限读取仓库元数据”（#348 评审）。
	// 归 not_found 的不确定文案，不能继续报“凭据无效”误导排查。
	ErrRepositoryNotAccessible = fmt.Errorf("%w: repository not found or not accessible", ErrNotFound)
)

// imageNameRe 约束 image 参数为 Harbor 仓库名（project/repository，可含多级路径；
// 不含 registry host、tag 或 digest）。与 API 层共用同一校验，保证先于任何外呼返回 400。
var imageNameRe = regexp.MustCompile(`^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$`)

// ValidImageName 报告 image 是否是合法的 project/repository 仓库名。
func ValidImageName(image string) bool {
	return len(image) <= 255 && imageNameRe.MatchString(image)
}

// StatusError 携带 HTTP 状态与响应片段；errors.Is 可以匹配上面的哨兵。
// 原始响应体只截断保留一小段（排障够用，不放大日志；且**不含**凭据）。
type StatusError struct {
	Status int
	Body   string
	err    error
}

func (e *StatusError) Error() string {
	if e.Status == 0 {
		return e.err.Error()
	}
	return fmt.Sprintf("%s: HTTP %d%s", e.err.Error(), e.Status, bodySuffix(e.Body))
}

func (e *StatusError) Unwrap() error { return e.err }

func bodySuffix(body string) string {
	if body == "" {
		return ""
	}
	return " body=" + body
}

func statusErr(sentinel error, status int, body string) error {
	return &StatusError{Status: status, Body: truncateBody(body), err: sentinel}
}

func truncateBody(s string) string {
	s = strings.TrimSpace(s)
	if len(s) <= 512 {
		return s
	}
	return s[:512] + "…"
}

// Repository 是 Harbor 仓库列表的一项（name 是含 project 的完整仓库名）。
type Repository struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// RepositoryList 是仓库列举结果（含过滤计数，供前端提示“隐藏了多少”）。
type RepositoryList struct {
	Repositories []Repository
	Truncated    bool
	// Excluded 是命中排除规则、未返回的仓库数（#299：构建缓存仓库）。
	Excluded int
}

// Options 是客户端构造参数。
type Options struct {
	// BaseURL 例如 https://harbor.example.com，末尾斜杠自行裁剪。
	BaseURL string
	// Username / Password 走 HTTP Basic；两者都为空 = 匿名（公开 Harbor）。
	Username string
	Password string
	// CAFile 是自签 CA 的 PEM 路径；空 = 系统根证书。
	CAFile string
	// Insecure 仅排障；为 true 时调用方必须打 WARN 日志（本包不打，避免重复）。
	Insecure bool
	// Timeout 默认 15s；0 取默认。
	Timeout time.Duration
	// ExcludeRepositories 是要从列表里剔除的仓库名 glob（空 = 不剔除）。
	// `*` 匹配任意字符（含 `/`），`?` 匹配单字符；大小写不敏感。
	ExcludeRepositories []string
}

// Client 是 Harbor v2.0 的只读 HTTP 客户端。
type Client struct {
	base    string
	user    string
	pass    string
	http    *http.Client
	exclude []*regexp.Regexp
}

// pageSize 是 Harbor 分页大小（v2.0 上限 100）。
const pageSize = 100

// maxScanPages 是关键字过滤时最多翻的页数（1 页 100 条 → 最多扫 2000 个仓库）。
// 命中上限即视为 truncated，提示前端收窄关键字——不让一次请求把 Harbor 拖垮。
const maxScanPages = 20

// NewClient 构造客户端。CAFile 给了却读不出 / 解析不了是错误（配错了立刻暴露，
// 不静默回退系统根证书——那会把 tls_error 伪装成偶发）。
func NewClient(o Options) (*Client, error) {
	base := strings.TrimRight(strings.TrimSpace(o.BaseURL), "/")
	if base == "" {
		return nil, errors.New("imagereg: BaseURL 不能为空")
	}
	if u, err := url.Parse(base); err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, fmt.Errorf("imagereg: BaseURL %q 非法（需要 http/https）", base)
	}
	timeout := o.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if o.Insecure {
		tlsCfg.InsecureSkipVerify = true
	} else if o.CAFile != "" {
		pem, err := os.ReadFile(o.CAFile)
		if err != nil {
			return nil, fmt.Errorf("imagereg: 读 CA %q: %w", o.CAFile, err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("imagereg: CA %q 里没有可用证书", o.CAFile)
		}
		tlsCfg.RootCAs = pool
	}
	return &Client{
		base:    base,
		user:    o.Username,
		pass:    o.Password,
		exclude: compileExcludeRepositories(o.ExcludeRepositories),
		http: &http.Client{
			Timeout: timeout,
			Transport: &http.Transport{
				TLSClientConfig:     tlsCfg,
				MaxIdleConnsPerHost: 4,
			},
		},
	}, nil
}

// compileExcludeRepositories 把仓库名 glob 编译成大小写不敏感的正则。
// `*` 允许跨 `/`（`*/cache` 要命中 `ai-dailybuild/<repo>/cache`），`?` 匹配单字符；
// 其余字符按字面量处理，模式里出现正则元字符不会改变语义。
func compileExcludeRepositories(patterns []string) []*regexp.Regexp {
	out := make([]*regexp.Regexp, 0, len(patterns))
	for _, raw := range patterns {
		pattern := strings.TrimSpace(raw)
		if pattern == "" {
			continue
		}
		var b strings.Builder
		b.WriteString("(?i)^")
		for _, r := range pattern {
			switch r {
			case '*':
				b.WriteString(".*")
			case '?':
				b.WriteString(".")
			default:
				b.WriteString(regexp.QuoteMeta(string(r)))
			}
		}
		b.WriteString("$")
		re, err := regexp.Compile(b.String())
		if err != nil {
			continue // 构建出来的模式不会失败；防御一下不让配置拖垮启动
		}
		out = append(out, re)
	}
	return out
}

// excludedRepo 报告仓库名是否命中排除规则（#299：构建缓存仓库）。
func (c *Client) excludedRepo(name string) bool {
	for _, re := range c.exclude {
		if re.MatchString(name) {
			return true
		}
	}
	return false
}

// Host 返回配置里的 registry host（scheme://host），供 API 层回显（不含任何凭据）。
func (c *Client) Host() string {
	if c == nil {
		return ""
	}
	if u, err := url.Parse(c.base); err == nil {
		return u.Scheme + "://" + u.Host
	}
	return c.base
}

// do 发一次 GET 并返回状态码、响应体与 `X-Total-Count`（没有则 -1）；错误已分类。
func (c *Client) do(ctx context.Context, path string) (int, []byte, int, error) {
	if c == nil || c.http == nil {
		return 0, nil, -1, statusErr(ErrNetwork, 0, "")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+path, nil)
	if err != nil {
		return 0, nil, -1, fmt.Errorf("%w: %v", ErrBadResponse, err)
	}
	if c.user != "" && c.pass != "" {
		req.SetBasicAuth(c.user, c.pass)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		return 0, nil, -1, classifyTransport(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return resp.StatusCode, nil, -1, classifyTransport(err)
	}
	total := -1
	if raw := strings.TrimSpace(resp.Header.Get("X-Total-Count")); raw != "" {
		if n, convErr := strconv.Atoi(raw); convErr == nil {
			total = n
		}
	}
	return resp.StatusCode, body, total, nil
}

// get 发 GET：非 2xx 返回分类错误；2xx 返回原始 body 与 X-Total-Count。
func (c *Client) get(ctx context.Context, path string) ([]byte, int, error) {
	status, body, total, err := c.do(ctx, path)
	if err != nil {
		return nil, -1, err
	}
	if status < 200 || status >= 300 {
		return nil, -1, statusErrorByCode(status, string(body))
	}
	return body, total, nil
}

func statusErrorByCode(status int, body string) error {
	switch {
	case status == http.StatusUnauthorized:
		return statusErr(ErrUnauthorized, status, body)
	case status == http.StatusForbidden:
		return statusErr(ErrForbidden, status, body)
	case status == http.StatusNotFound:
		return statusErr(ErrNotFound, status, body)
	case status >= 500 && status <= 599:
		return statusErr(ErrUpstream, status, body)
	default:
		return statusErr(ErrBadResponse, status, body)
	}
}

// classifyTransport 把传输层错误收敛到 TLS / 超时 / 网络（TLS 单列：自签证书问题
// 绝不能被当成网络问题查半天）。
func classifyTransport(err error) error {
	if err == nil {
		return nil
	}
	var tlsErr *tls.CertificateVerificationError
	var unknownAuthority x509.UnknownAuthorityError
	var hostnameErr x509.HostnameError
	var certInvalid x509.CertificateInvalidError
	switch {
	case errors.As(err, &tlsErr),
		errors.As(err, &unknownAuthority),
		errors.As(err, &hostnameErr),
		errors.As(err, &certInvalid):
		return fmt.Errorf("%w: %v", ErrTLS, err)
	}
	if ne, ok := err.(interface{ Timeout() bool }); ok && ne.Timeout() {
		return fmt.Errorf("%w: %v", ErrTimeout, err)
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return fmt.Errorf("%w: %v", ErrTimeout, err)
	}
	return fmt.Errorf("%w: %v", ErrNetwork, err)
}

// harborRepo 是 /api/v2.0/repositories 的一项。两个名字字段都收（不同 Harbor 版本
// 分别给 `name` / `repository_name`），取第一个非空。
type harborRepo struct {
	Name           string `json:"name"`
	RepositoryName string `json:"repository_name"`
	Description    string `json:"description"`
}

func (h harborRepo) fullName() string {
	if n := strings.TrimSpace(h.Name); n != "" {
		return n
	}
	return strings.TrimSpace(h.RepositoryName)
}

// Repositories 列出仓库（可带关键字做**客户端**子串过滤，大小写不敏感，匹配
// 仓库名与描述；命中 ExcludeRepositories 的仓库被剔除并计入 Excluded）：
//   - Truncated = 命中 limit 或扫描页数上限时仍有更多结果，前端应提示收窄关键字；
//   - 全局仓库接口失败且给了关键字时，回退 /api/v2.0/search。
//
// 剔除发生在 limit 截断之前：构建缓存仓库不占前端的名额（#299）。
func (c *Client) Repositories(ctx context.Context, keyword string, limit int) (RepositoryList, error) {
	if limit <= 0 {
		limit = 200
	}
	kw := strings.ToLower(strings.TrimSpace(keyword))
	seen := map[string]bool{}
	res := RepositoryList{Repositories: make([]Repository, 0, min(limit, pageSize))}

	for page := 1; page <= maxScanPages; page++ {
		path := fmt.Sprintf("/api/v2.0/repositories?page=%d&page_size=%d", page, pageSize)
		body, _, err := c.get(ctx, path)
		if err != nil {
			if page == 1 && kw != "" {
				// 老 Harbor 的全局仓库接口可能不可用；有关键字时用 search 兜底。
				if repos, sErr := c.searchRepositories(ctx, keyword, limit); sErr == nil {
					return repos, nil
				}
			}
			return RepositoryList{}, err
		}
		var items []harborRepo
		if err := json.Unmarshal(body, &items); err != nil {
			return RepositoryList{}, fmt.Errorf("%w: 解码仓库列表失败: %v", ErrBadResponse, err)
		}
		for _, it := range items {
			name := it.fullName()
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			if kw != "" && !strings.Contains(strings.ToLower(name), kw) &&
				!strings.Contains(strings.ToLower(it.Description), kw) {
				continue
			}
			if c.excludedRepo(name) {
				res.Excluded++
				continue
			}
			res.Repositories = append(res.Repositories, Repository{Name: name, Description: it.Description})
			if len(res.Repositories) >= limit {
				res.Truncated = true
				return res, nil
			}
		}
		if len(items) < pageSize {
			break // 末页
		}
		if page == maxScanPages {
			res.Truncated = true
		}
	}
	return res, nil
}

// searchRepositories 是 /api/v2.0/search?q= 的兜底（只取 repository 结果）。
func (c *Client) searchRepositories(ctx context.Context, keyword string, limit int) (RepositoryList, error) {
	path := "/api/v2.0/search?q=" + url.QueryEscape(keyword)
	body, _, err := c.get(ctx, path)
	if err != nil {
		return RepositoryList{}, err
	}
	var payload struct {
		Repository []harborRepo `json:"repository"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return RepositoryList{}, fmt.Errorf("%w: 解码搜索结果失败: %v", ErrBadResponse, err)
	}
	res := RepositoryList{Repositories: make([]Repository, 0, len(payload.Repository))}
	for _, it := range payload.Repository {
		name := it.fullName()
		if name == "" {
			continue
		}
		if c.excludedRepo(name) {
			res.Excluded++
			continue
		}
		res.Repositories = append(res.Repositories, Repository{Name: name, Description: it.Description})
		if len(res.Repositories) >= limit {
			break
		}
	}
	return res, nil
}

// harborArtifact 是 /artifacts?with_tag=true 的一项。
type harborArtifact struct {
	Tags []struct {
		Name string `json:"name"`
	} `json:"tags"`
}

type harborProject struct {
	Name        string `json:"name"`
	ProjectName string `json:"project_name"`
}

func (h harborProject) fullName() string {
	if n := strings.TrimSpace(h.Name); n != "" {
		return n
	}
	return strings.TrimSpace(h.ProjectName)
}

// Tags 列某个镜像（`project/repository`）的标签名，按页返回。
// 返回 (标签, 下一页页码或 0, error)；镜像名必须是 `project/repo` 形态。
func (c *Client) Tags(ctx context.Context, image string, page int) ([]string, int, error) {
	image = strings.TrimSpace(image)
	if !ValidImageName(image) {
		return nil, 0, fmt.Errorf("%w，收到 %q", ErrInvalidImage, image)
	}
	project, repo, _ := strings.Cut(image, "/")
	if page <= 0 {
		page = 1
	}
	// Harbor 的 gin 路由会先把 URL 解码一次再按 `/` 切路由，所以多级仓库名
	// （`project/repo/cache`）里的 `/` 必须编码**两次**（`%252F`）才能命中：
	//   /repositories/a%2Fb/artifacts  → 解码成 /repositories/a/b/artifacts → 404
	//   /repositories/a%252Fb/artifacts → 解码一次仍是 a%2Fb，handler 再解码 → a/b
	// 单级仓库名 double-escape 后不变。
	escapedRepo := url.PathEscape(url.PathEscape(repo))
	path := fmt.Sprintf("/api/v2.0/projects/%s/repositories/%s/artifacts?page=%d&page_size=%d&with_tag=true&q=tags=*",
		url.PathEscape(project), escapedRepo, page, pageSize)
	body, _, err := c.get(ctx, path)
	if err != nil {
		return nil, 0, c.classifyTagsError(ctx, project, repo, err)
	}
	var items []harborArtifact
	if err := json.Unmarshal(body, &items); err != nil {
		return nil, 0, fmt.Errorf("%w: 解码标签列表失败: %v", ErrBadResponse, err)
	}
	if len(items) == 0 {
		// Harbor 2.x 正常会对不存在的仓库回 404；但部分版本/代理对不存在仓库回
		// 200 + []（#348）。必须先确认仓库元数据存在，才能把空列表当成“可用且无标签”，
		// 也才能把空标签的合法仓库与不存在的仓库区分开。
		if err := c.requireRepository(ctx, project, repo); err != nil {
			return nil, 0, err
		}
	}
	tags := make([]string, 0, len(items))
	seen := map[string]bool{}
	for _, it := range items {
		for _, t := range it.Tags {
			name := strings.TrimSpace(t.Name)
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			tags = append(tags, name)
		}
	}
	next := 0
	if len(items) == pageSize {
		next = page + 1 // 满页 = 可能还有下一页（前端按 next_page 继续要）
	}
	return tags, next, nil
}

// repositoryDetail 探测仓库元数据，返回原始错误（不在这里做二次归因）。
// 多级仓库名需双重编码（同 Tags 注释）。
func (c *Client) repositoryDetail(ctx context.Context, project, repo string) error {
	_, _, err := c.get(ctx, repositoryDetailPath(project, repo))
	return err
}

// repositoryDetailPath 是 Harbor 仓库元数据路径；多级仓库名需双重编码（同 Tags 注释）。
func repositoryDetailPath(project, repo string) string {
	return fmt.Sprintf("/api/v2.0/projects/%s/repositories/%s",
		url.PathEscape(project), url.PathEscape(url.PathEscape(repo)))
}

// requireRepository 确认仓库存在；用于 artifacts 返回 200 + [] 时区分“合法仓库暂无
// 标签”与“仓库不存在”。仓库元数据返回 401/403 时与列表失败走同一套归因，
// 并复用这次探测结果，避免重复请求元数据端点。
func (c *Client) requireRepository(ctx context.Context, project, repo string) error {
	err := c.repositoryDetail(ctx, project, repo)
	if err == nil {
		return nil
	}
	if errors.Is(err, ErrNotFound) {
		return fmt.Errorf("%w: repository %q not found in project %q", ErrRepositoryNotFound, repo, project)
	}
	if errors.Is(err, ErrUnauthorized) || errors.Is(err, ErrForbidden) {
		return c.classifyTagsErrorWithRepo(ctx, project, repo, err, err, true)
	}
	return err
}

// classifyTagsError 把 artifacts 的错误归到准确类别（需要时探测仓库元数据一次）。
func (c *Client) classifyTagsError(ctx context.Context, project, repo string, original error) error {
	return c.classifyTagsErrorWithRepo(ctx, project, repo, original, nil, false)
}

// classifyTagsErrorWithRepo 把 artifacts / 仓库元数据探测的错误归到准确类别。
//
// Harbor API v2 的 RBAC 会先于资源查找执行：项目不存在时，已认证调用方拿到 403、
// 匿名调用方拿到 401；项目存在但当前账号无权限时同样是 401/403。管理员或覆盖所有
// 项目的凭证才可能拿到项目 404。因此：
//   - 项目详情 200：项目存在且可读；原来的 404 归为仓库不存在；401/403 再看仓库元数据；
//   - 项目详情 404：项目不存在；
//   - 项目详情 401/403：再查“当前账号可见的项目列表”。列表里精确命中项目说明项目
//     存在；列表里没有则可能是项目不存在，也可能是不可见的私有项目，Harbor 对非管理员
//     账号有意不区分这两者。此时归为 ErrProjectNotAccessible（reason=not_found，
//     文案说明两种可能），不要把不存在的事说成“凭据无效”。
//
// 对可见项目（项目详情 200 或命中可见列表）的 artifacts 401/403，再探测仓库元数据：
//   - 200：仓库存在 → 403 是无权限（ErrForbidden）；401 保留原错误；
//   - 404：仓库不存在 → ErrRepositoryNotFound；
//   - 401/403：Harbor 的 Repository Read 权限也会把缺失仓库掩码成 401/403，无法
//     区分“不存在”与“无权读仓库元数据” → ErrRepositoryNotAccessible（not_found 的
//     不确定文案），不能继续落到“凭据无效”；
//   - 其它失败：保留原始错误，不能凭失败探测编造结论。
//
// probed/repoErr 允许 requireRepository 复用已经拿到的元数据结果，避免重复请求。
func (c *Client) classifyTagsErrorWithRepo(ctx context.Context, project, repo string, original, repoErr error, probed bool) error {
	if original == nil {
		return nil
	}
	if !errors.Is(original, ErrNotFound) && !errors.Is(original, ErrUnauthorized) && !errors.Is(original, ErrForbidden) {
		return original
	}
	_, _, projectErr := c.get(ctx, "/api/v2.0/projects/"+url.PathEscape(project))
	switch {
	case projectErr == nil:
		return c.classifyVisibleProjectRepository(ctx, project, repo, original, repoErr, probed)
	case errors.Is(projectErr, ErrNotFound):
		return fmt.Errorf("%w: project %q not found", ErrProjectNotFound, project)
	case errors.Is(projectErr, ErrUnauthorized), errors.Is(projectErr, ErrForbidden):
		listed, listErr := c.projectListed(ctx, project)
		if listErr != nil {
			return original
		}
		if listed {
			return c.classifyVisibleProjectRepository(ctx, project, repo, original, repoErr, probed)
		}
		// 配置了凭据且项目列表（匿名可见范围）里没有：有效凭据访问缺失项目会得到 403，
		// 401 说明注册表没有接受这组凭据，仍归为认证失败。
		if errors.Is(original, ErrUnauthorized) && c.hasCredentials() {
			return original
		}
		return fmt.Errorf("%w: project %q not found or not accessible to current account", ErrProjectNotAccessible, project)
	default:
		return original
	}
}

// classifyVisibleProjectRepository 处理已经确认项目存在/可见的 artifacts 失败。
func (c *Client) classifyVisibleProjectRepository(ctx context.Context, project, repo string, original, repoErr error, probed bool) error {
	if errors.Is(original, ErrNotFound) {
		return fmt.Errorf("%w: repository %q not found in project %q", ErrRepositoryNotFound, repo, project)
	}
	if !errors.Is(original, ErrUnauthorized) && !errors.Is(original, ErrForbidden) {
		return original
	}
	if !probed {
		repoErr = c.repositoryDetail(ctx, project, repo)
	}
	switch {
	case repoErr == nil:
		if errors.Is(original, ErrForbidden) {
			return fmt.Errorf("%w: project %q exists but current account cannot read its artifacts", ErrForbidden, project)
		}
		return original
	case errors.Is(repoErr, ErrNotFound):
		return fmt.Errorf("%w: repository %q not found in project %q", ErrRepositoryNotFound, repo, project)
	case errors.Is(repoErr, ErrUnauthorized), errors.Is(repoErr, ErrForbidden):
		return fmt.Errorf("%w: repository %q not found or not accessible to current account", ErrRepositoryNotAccessible, repo)
	default:
		return original
	}
}

// hasCredentials 报告客户端是否会发送 HTTP Basic 凭据（与 do 的条件保持一致）。
func (c *Client) hasCredentials() bool {
	return c != nil && c.user != "" && c.pass != ""
}

// projectListed 在当前凭据可见的项目里按精确名称查找项目。Harbor 的 ListProjects
// 对非管理员只返回公开项目与账号所属项目，因此“未命中”只能说明不可见，不能单独
// 证明项目不存在。name 查询在 Harbor 里是模糊匹配，必须在结果里按完整名称过滤。
func (c *Client) projectListed(ctx context.Context, project string) (bool, error) {
	for page := 1; page <= maxScanPages; page++ {
		path := fmt.Sprintf("/api/v2.0/projects?name=%s&page=%d&page_size=%d",
			url.QueryEscape(project), page, pageSize)
		body, total, err := c.get(ctx, path)
		if err != nil {
			return false, err
		}
		var items []harborProject
		if err := json.Unmarshal(body, &items); err != nil {
			return false, fmt.Errorf("%w: 解码项目列表失败: %v", ErrBadResponse, err)
		}
		for _, it := range items {
			if it.fullName() == project {
				return true, nil
			}
		}
		if len(items) < pageSize || (total >= 0 && page*pageSize >= total) {
			return false, nil
		}
	}
	return false, fmt.Errorf("%w: 项目列表超过扫描上限", ErrBadResponse)
}
