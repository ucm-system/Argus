package store

// Skill 库（D-91；views/03 §3.2 的 skills / skill_versions）。
//
// 语义要点：
//   - 版本历史不可变：已发布过的版本 locked 永久不可改、非最新版本不可改；只有最新且未发布过的
//     草稿版本可由 UpdateDraftVersion 原地替换（D-97），其余版本只能 AppendVersion 追加新版本；
//   - 生命周期 draft → published → deprecated：Publish 把 published_version 钉到某个已存在的
//     不可变版本上；Deprecate 只改 lifecycle 标记，行与全部版本保留；
//   - 不提供物理删除 / 归档：废弃即终态标记，可再次 Publish 重新启用；
//   - seq 是稳定序号：创建时取 max+1（事务级 advisory lock 串行化），不重排、不复用；
//   - runners / tags / refs 都是 jsonb 数组，平台不校验引用的 Runner / 部署 YAML / issue 是否存在。

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// skillSeqLockKey 是"取下一个 seq"的串行化锁键（pg_advisory_xact_lock）。
const skillSeqLockKey int64 = 8907002

// SkillRepo 是 Skill 库的仓储。
type SkillRepo struct{ s *Store }

// Skill 是 skills 的一行（条目元数据；不含正文）。
type Skill struct {
	ID                 string
	Seq                int
	Slug               string
	Title              string
	Summary            string
	Kind               string
	Status             string
	Owner              string
	Runners            []string
	RunnerVersionRange *string
	Tags               []string
	LatestVersion      int
	PublishedVersion   *int
	PublishedBy        *string
	PublishedAt        *time.Time
	DeprecatedBy       *string
	DeprecatedAt       *time.Time
	DeprecatedNote     *string
	CreatedBy          string
	CreatedAt          time.Time
	UpdatedBy          string
	UpdatedAt          time.Time
}

// SkillRef 是版本里一条关联对象（refs[] 的元素）。
type SkillRef struct {
	Kind  string  `json:"kind"`
	Ref   string  `json:"ref"`
	Label *string `json:"label,omitempty"`
}

// SkillVersion 是 skill_versions 的一行。
// ListVersions 只回元数据（Content 为空，SizeBytes 由 octet_length 现算）；GetVersion 回全文。
type SkillVersion struct {
	SkillID string
	Version int
	Content string
	Refs    []SkillRef
	// Files 是附加文本文件（scripts/ / references/ / assets/ …，不含 SKILL.md——SKILL.md 始终是 Content）。
	// ListVersions / GetVersion 的 Files 列表按 path 升序，只含元数据（Content 为空）；
	// Content 由 GetFile 按需取（progressive disclosure）。
	Files     []SkillFile
	Note      *string
	SHA256    string
	SizeBytes int
	// Locked 为 true 表示该版本曾经被发布过，永久不可修改；未发布的最新版本可原地替换（D-97）。
	Locked    bool
	CreatedBy string
	CreatedAt time.Time
}

// SkillFile 是 skill_version_files 的一行（附加文本文件）。
type SkillFile struct {
	SkillID   string
	Version   int
	Path      string
	Content   string
	SHA256    string
	SizeBytes int
}

// SkillFilter 是 List 的过滤条件（全部为 AND）。
type SkillFilter struct {
	// Statuses 非空时按状态 IN 过滤。
	Statuses []string
	Kind     string
	// Runner 精确命中 runners 数组里的一项；RunnerVersion 非空时再按版本约束过滤
	// （约束为空的 Skill 视为任意版本）。RunnerVersion 只在 Runner 非空时有意义。
	Runner        string
	RunnerVersion string
	Tag           string
	// Q 是大小写不敏感的子串，匹配 slug / title / summary / owner。
	Q string
	// RefKind + Ref 同时非空时，只返回**已发布版本**的 refs 含该关联对象的 Skill
	// （隐含 status=published 且 published_version 非空）。
	RefKind string
	Ref     string
}

const skillCols = `id, seq, slug, title, summary, kind, status, owner, runners, runner_version_range,
	tags, latest_version, published_version, published_by, published_at, deprecated_by, deprecated_at,
	deprecated_note, created_by, created_at, updated_by, updated_at`

const skillVersionMetaCols = `skill_id, version, refs, note, sha256, octet_length(content), locked, created_by, created_at`

const skillVersionCols = `skill_id, version, content, refs, note, sha256, octet_length(content), locked, created_by, created_at`

func scanSkill(row interface{ Scan(...any) error }) (*Skill, error) {
	var sk Skill
	var runners, tags []byte
	if err := row.Scan(&sk.ID, &sk.Seq, &sk.Slug, &sk.Title, &sk.Summary, &sk.Kind, &sk.Status,
		&sk.Owner, &runners, &sk.RunnerVersionRange, &tags, &sk.LatestVersion, &sk.PublishedVersion,
		&sk.PublishedBy, &sk.PublishedAt, &sk.DeprecatedBy, &sk.DeprecatedAt, &sk.DeprecatedNote,
		&sk.CreatedBy, &sk.CreatedAt, &sk.UpdatedBy, &sk.UpdatedAt); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(runners, &sk.Runners); err != nil {
		return nil, fmt.Errorf("decode runners: %w", err)
	}
	if err := json.Unmarshal(tags, &sk.Tags); err != nil {
		return nil, fmt.Errorf("decode tags: %w", err)
	}
	if sk.Runners == nil {
		sk.Runners = []string{}
	}
	if sk.Tags == nil {
		sk.Tags = []string{}
	}
	sk.CreatedAt = sk.CreatedAt.UTC()
	sk.UpdatedAt = sk.UpdatedAt.UTC()
	if sk.PublishedAt != nil {
		utc := sk.PublishedAt.UTC()
		sk.PublishedAt = &utc
	}
	if sk.DeprecatedAt != nil {
		utc := sk.DeprecatedAt.UTC()
		sk.DeprecatedAt = &utc
	}
	return &sk, nil
}

func scanSkillVersion(row interface{ Scan(...any) error }, withContent bool) (*SkillVersion, error) {
	var v SkillVersion
	var refs []byte
	var err error
	if withContent {
		err = row.Scan(&v.SkillID, &v.Version, &v.Content, &refs, &v.Note, &v.SHA256, &v.SizeBytes,
			&v.Locked, &v.CreatedBy, &v.CreatedAt)
	} else {
		err = row.Scan(&v.SkillID, &v.Version, &refs, &v.Note, &v.SHA256, &v.SizeBytes,
			&v.Locked, &v.CreatedBy, &v.CreatedAt)
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(refs, &v.Refs); err != nil {
		return nil, fmt.Errorf("decode refs: %w", err)
	}
	if v.Refs == nil {
		v.Refs = []SkillRef{}
	}
	v.CreatedAt = v.CreatedAt.UTC()
	return &v, nil
}

// NewSkillID 生成 sk_<unixNano>_<12hex>（不透明，与 dye_ 同款形态）。
func NewSkillID(now time.Time) string {
	return fmt.Sprintf("sk_%d_%s", now.UnixNano(), randomID(12))
}

func marshalSkillStrings(v []string) []byte {
	if v == nil {
		v = []string{}
	}
	b, _ := json.Marshal(v)
	return b
}

func marshalSkillRefs(v []SkillRef) []byte {
	if v == nil {
		v = []SkillRef{}
	}
	b, _ := json.Marshal(v)
	return b
}

// List 按过滤条件返回 Skill 条目（不含正文），按 seq 升序。
func (r *SkillRepo) List(ctx context.Context, tx pgx.Tx, f SkillFilter) ([]Skill, error) {
	var where []string
	var args []any
	next := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}
	from := `FROM skills s`
	if len(f.Statuses) > 0 {
		placeholders := make([]string, 0, len(f.Statuses))
		for _, st := range f.Statuses {
			args = append(args, st)
			placeholders = append(placeholders, fmt.Sprintf("$%d", len(args)))
		}
		where = append(where, "s.status IN ("+strings.Join(placeholders, ", ")+")")
	}
	if f.Kind != "" {
		where = append(where, "s.kind = "+next(f.Kind))
	}
	if f.Runner != "" {
		where = append(where, "s.runners @> "+next(string(marshalSkillStrings([]string{f.Runner})))+"::jsonb")
	}
	if f.Tag != "" {
		where = append(where, "s.tags @> "+next(string(marshalSkillStrings([]string{f.Tag})))+"::jsonb")
	}
	if f.Q != "" {
		p := next(f.Q)
		where = append(where, "(s.slug ILIKE '%' || "+p+" || '%' OR s.title ILIKE '%' || "+p+
			" || '%' OR s.summary ILIKE '%' || "+p+" || '%' OR s.owner ILIKE '%' || "+p+" || '%')")
	}
	if f.RefKind != "" && f.Ref != "" {
		from += ` JOIN skill_versions v ON v.skill_id = s.id AND v.version = s.published_version`
		where = append(where, "s.status = 'published'")
		where = append(where, "v.refs @> "+
			next(string(marshalSkillRefs([]SkillRef{{Kind: f.RefKind, Ref: f.Ref}})))+"::jsonb")
	}

	sql := `SELECT ` + qualifySkillCols("s") + ` ` + from
	if len(where) > 0 {
		sql += ` WHERE ` + strings.Join(where, " AND ")
	}
	sql += ` ORDER BY s.seq`
	rows, err := r.s.db(tx).Query(ctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list skills: %w", err)
	}
	defer rows.Close()
	var out []Skill
	for rows.Next() {
		sk, err := scanSkill(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan skill: %w", err)
		}
		if f.RunnerVersion != "" {
			rng := ""
			if sk.RunnerVersionRange != nil {
				rng = *sk.RunnerVersionRange
			}
			if !domain.VersionRangeMatches(rng, f.RunnerVersion) {
				continue
			}
		}
		out = append(out, *sk)
	}
	return out, rows.Err()
}

// qualifySkillCols 给列清单加上表别名前缀（join 时避免歧义）。
func qualifySkillCols(alias string) string {
	cols := strings.Split(skillCols, ",")
	for i, c := range cols {
		cols[i] = alias + "." + strings.TrimSpace(c)
	}
	return strings.Join(cols, ", ")
}

// Get 读一条 Skill；不存在返回 domain.ErrNotFound。
func (r *SkillRepo) Get(ctx context.Context, tx pgx.Tx, id string) (*Skill, error) {
	row := r.s.db(tx).QueryRow(ctx, `SELECT `+skillCols+` FROM skills WHERE id = $1`, id)
	sk, err := scanSkill(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("store: skill %s: %w", id, domain.ErrNotFound)
	}
	if err != nil {
		return nil, fmt.Errorf("store: get skill %s: %w", id, err)
	}
	return sk, nil
}

// GetBySlug 按稳定 slug 读 Skill；不存在返回 domain.ErrNotFound。
func (r *SkillRepo) GetBySlug(ctx context.Context, tx pgx.Tx, slug string) (*Skill, error) {
	row := r.s.db(tx).QueryRow(ctx, `SELECT `+skillCols+` FROM skills WHERE slug = $1`, slug)
	sk, err := scanSkill(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("store: skill slug %s: %w", slug, domain.ErrNotFound)
	}
	if err != nil {
		return nil, fmt.Errorf("store: get skill slug %s: %w", slug, err)
	}
	return sk, nil
}

// Create 插入一条 Skill：ID 缺省时生成，seq 取当前最大值 +1（稳定序号）。
func (r *SkillRepo) Create(ctx context.Context, tx pgx.Tx, sk *Skill) error {
	now := r.s.now()
	if sk.ID == "" {
		sk.ID = NewSkillID(now)
	}
	if sk.Status == "" {
		sk.Status = domain.SkillStatusDraft
	}
	if _, err := r.s.db(tx).Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, skillSeqLockKey); err != nil {
		return fmt.Errorf("store: lock skill seq: %w", err)
	}
	if err := r.s.db(tx).QueryRow(ctx, `SELECT COALESCE(MAX(seq), 0) + 1 FROM skills`).Scan(&sk.Seq); err != nil {
		return fmt.Errorf("store: next skill seq: %w", err)
	}
	if _, err := r.s.db(tx).Exec(ctx, `
		INSERT INTO skills (id, seq, slug, title, summary, kind, status, owner, runners,
		                    runner_version_range, tags, latest_version, created_by, created_at,
		                    updated_by, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $13, $14)`,
		sk.ID, sk.Seq, sk.Slug, sk.Title, sk.Summary, sk.Kind, sk.Status, sk.Owner,
		string(marshalSkillStrings(sk.Runners)), sk.RunnerVersionRange,
		string(marshalSkillStrings(sk.Tags)), sk.LatestVersion,
		actorOf(sk.CreatedBy), now); err != nil {
		if isUniqueViolation(err) {
			return fmt.Errorf("store: skill %s: %w", sk.ID, domain.ErrConflict)
		}
		return fmt.Errorf("store: create skill %s: %w", sk.ID, err)
	}
	sk.CreatedAt, sk.UpdatedAt = now, now
	sk.CreatedBy, sk.UpdatedBy = actorOf(sk.CreatedBy), actorOf(sk.CreatedBy)
	return nil
}

// UpdateMeta 只改元数据（slug / 状态 / 版本内容不可通过这里改）。
// 不存在返回 domain.ErrNotFound。
func (r *SkillRepo) UpdateMeta(ctx context.Context, tx pgx.Tx, sk *Skill) error {
	now := r.s.now()
	tag, err := r.s.db(tx).Exec(ctx, `
		UPDATE skills
		   SET title = $2, summary = $3, kind = $4, owner = $5, runners = $6,
		       runner_version_range = $7, tags = $8, updated_by = $9, updated_at = $10
		 WHERE id = $1`,
		sk.ID, sk.Title, sk.Summary, sk.Kind, sk.Owner,
		string(marshalSkillStrings(sk.Runners)), sk.RunnerVersionRange,
		string(marshalSkillStrings(sk.Tags)), actorOf(sk.UpdatedBy), now)
	if err != nil {
		return fmt.Errorf("store: update skill %s: %w", sk.ID, err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("store: skill %s: %w", sk.ID, domain.ErrNotFound)
	}
	sk.UpdatedAt = now
	sk.UpdatedBy = actorOf(sk.UpdatedBy)
	return nil
}

// AppendVersion 追加一个**不可变**版本：版本号 = latest_version + 1（同事务内回写）。
// Skill 不存在返回 domain.ErrNotFound；SHA256 由 content 原文现算并回填。
func (r *SkillRepo) AppendVersion(ctx context.Context, tx pgx.Tx, v *SkillVersion) error {
	now := r.s.now()
	if err := r.s.db(tx).QueryRow(ctx, `
		UPDATE skills
		   SET latest_version = latest_version + 1, updated_by = $2, updated_at = $3
		 WHERE id = $1
		 RETURNING latest_version`, v.SkillID, actorOf(v.CreatedBy), now).Scan(&v.Version); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("store: skill %s: %w", v.SkillID, domain.ErrNotFound)
		}
		return fmt.Errorf("store: bump skill version %s: %w", v.SkillID, err)
	}
	sum := sha256.Sum256([]byte(v.Content))
	v.SHA256 = hex.EncodeToString(sum[:])
	if _, err := r.s.db(tx).Exec(ctx, `
		INSERT INTO skill_versions (skill_id, version, content, refs, note, sha256, created_by, created_at)
		VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)`,
		v.SkillID, v.Version, v.Content, string(marshalSkillRefs(v.Refs)), v.Note, v.SHA256,
		actorOf(v.CreatedBy), now); err != nil {
		if isUniqueViolation(err) {
			return fmt.Errorf("store: skill version %s@%d: %w", v.SkillID, v.Version, domain.ErrConflict)
		}
		return fmt.Errorf("store: append skill version %s@%d: %w", v.SkillID, v.Version, err)
	}
	v.CreatedAt = now
	v.CreatedBy = actorOf(v.CreatedBy)
	v.SizeBytes = len(v.Content)
	if v.Files == nil {
		v.Files = []SkillFile{}
	}
	for i := range v.Files {
		f := &v.Files[i]
		sum := sha256.Sum256([]byte(f.Content))
		f.SHA256 = hex.EncodeToString(sum[:])
		f.SizeBytes = len(f.Content)
		f.SkillID, f.Version = v.SkillID, v.Version
		if _, err := r.s.db(tx).Exec(ctx, `
			INSERT INTO skill_version_files (skill_id, version, path, content, sha256)
			VALUES ($1, $2, $3, $4, $5)`,
			v.SkillID, v.Version, f.Path, f.Content, f.SHA256); err != nil {
			if isUniqueViolation(err) {
				return fmt.Errorf("store: skill file %s@%d:%s: %w", v.SkillID, v.Version, f.Path, domain.ErrConflict)
			}
			return fmt.Errorf("store: append skill file %s@%d:%s: %w", v.SkillID, v.Version, f.Path, err)
		}
	}
	return nil
}

// UpdateDraftVersion 原地替换一个**最新且从未发布过**的版本（D-97）。
//
// 允许条件由 SQL 原子判断：版本号 = skills.latest_version 且 locked = false。
// 已发布过的版本（locked = true）或非最新版本返回 domain.ErrConflict；版本不存在返回 ErrNotFound。
// SKILL.md（content）、refs、note、sha256 与附加文件整体替换；created_by / created_at 保持首次创建值，
// skills.updated_by / updated_at 记录本次编辑人。不改变版本号 / latest_version / published_version。
func (r *SkillRepo) UpdateDraftVersion(ctx context.Context, tx pgx.Tx, v *SkillVersion, actor string) error {
	now := r.s.now()
	sum := sha256.Sum256([]byte(v.Content))
	v.SHA256 = hex.EncodeToString(sum[:])
	v.SizeBytes = len(v.Content)
	tag, err := r.s.db(tx).Exec(ctx, `
		UPDATE skill_versions v
		   SET content = $3, refs = $4::jsonb, note = $5, sha256 = $6
		  FROM skills s
		 WHERE v.skill_id = $1 AND v.version = $2 AND s.id = v.skill_id
		   AND v.version = s.latest_version AND v.locked = false`,
		v.SkillID, v.Version, v.Content, string(marshalSkillRefs(v.Refs)), v.Note, v.SHA256)
	if err != nil {
		return fmt.Errorf("store: update skill version %s@%d: %w", v.SkillID, v.Version, err)
	}
	if tag.RowsAffected() == 0 {
		var latest int
		var locked bool
		err := r.s.db(tx).QueryRow(ctx, `
			SELECT s.latest_version, v.locked
			  FROM skills s JOIN skill_versions v ON v.skill_id = s.id AND v.version = $2
			 WHERE s.id = $1`, v.SkillID, v.Version).Scan(&latest, &locked)
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("store: skill version %s@%d: %w", v.SkillID, v.Version, domain.ErrNotFound)
		}
		if err != nil {
			return fmt.Errorf("store: inspect skill version %s@%d: %w", v.SkillID, v.Version, err)
		}
		if locked || latest != v.Version {
			return fmt.Errorf("store: skill version %s@%d is locked or not latest: %w", v.SkillID, v.Version, domain.ErrConflict)
		}
		return fmt.Errorf("store: skill version %s@%d not editable: %w", v.SkillID, v.Version, domain.ErrConflict)
	}
	if _, err := r.s.db(tx).Exec(ctx, `DELETE FROM skill_version_files WHERE skill_id = $1 AND version = $2`,
		v.SkillID, v.Version); err != nil {
		return fmt.Errorf("store: clear skill files %s@%d: %w", v.SkillID, v.Version, err)
	}
	if v.Files == nil {
		v.Files = []SkillFile{}
	}
	for i := range v.Files {
		f := &v.Files[i]
		fsum := sha256.Sum256([]byte(f.Content))
		f.SHA256 = hex.EncodeToString(fsum[:])
		f.SizeBytes = len(f.Content)
		f.SkillID, f.Version = v.SkillID, v.Version
		if _, err := r.s.db(tx).Exec(ctx, `
			INSERT INTO skill_version_files (skill_id, version, path, content, sha256)
			VALUES ($1, $2, $3, $4, $5)`,
			v.SkillID, v.Version, f.Path, f.Content, f.SHA256); err != nil {
			return fmt.Errorf("store: update skill file %s@%d:%s: %w", v.SkillID, v.Version, f.Path, err)
		}
	}
	if _, err := r.s.db(tx).Exec(ctx, `UPDATE skills SET updated_by = $2, updated_at = $3 WHERE id = $1`,
		v.SkillID, actorOf(actor), now); err != nil {
		return fmt.Errorf("store: touch skill %s after version update: %w", v.SkillID, err)
	}
	return nil
}

// DiscardDraftVersion 丢弃最新且从未发布过的草稿版本（D-97/D-99）：
//   - latest_version > 1：删除该版本及附加文件，latest_version 回退 1；
//   - latest_version = 1：这是从未发布过的唯一草稿版本，丢弃 = 删除整个草稿 Skill（行 / 版本 / 附件）。
//
// 已发布过（locked）或非最新版本返回 domain.ErrConflict；Skill / 版本不存在返回 ErrNotFound。
// 返回 skillDeleted=true 表示整个草稿 Skill 被删除。
func (r *SkillRepo) DiscardDraftVersion(ctx context.Context, tx pgx.Tx, skillID string, version int, actor string) (skillDeleted bool, err error) {
	now := r.s.now()
	var latest int
	var published *int
	err = r.s.db(tx).QueryRow(ctx, `
		SELECT latest_version, published_version FROM skills WHERE id = $1 FOR UPDATE`, skillID).Scan(&latest, &published)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("store: skill %s: %w", skillID, domain.ErrNotFound)
	}
	if err != nil {
		return false, fmt.Errorf("store: lock skill %s: %w", skillID, err)
	}
	if version != latest {
		return false, fmt.Errorf("store: skill version %s@%d is not latest: %w", skillID, version, domain.ErrConflict)
	}
	var locked bool
	err = r.s.db(tx).QueryRow(ctx,
		`SELECT locked FROM skill_versions WHERE skill_id = $1 AND version = $2`, skillID, version).Scan(&locked)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("store: skill version %s@%d: %w", skillID, version, domain.ErrNotFound)
	}
	if err != nil {
		return false, fmt.Errorf("store: inspect skill version %s@%d: %w", skillID, version, err)
	}
	if locked {
		return false, fmt.Errorf("store: skill version %s@%d is locked: %w", skillID, version, domain.ErrConflict)
	}
	if latest == 1 {
		if published != nil {
			return false, fmt.Errorf("store: skill %s has published version: %w", skillID, domain.ErrConflict)
		}
		if _, err := r.s.db(tx).Exec(ctx, `DELETE FROM skill_version_files WHERE skill_id = $1 AND version = $2`,
			skillID, version); err != nil {
			return false, fmt.Errorf("store: discard skill files %s@%d: %w", skillID, version, err)
		}
		if _, err := r.s.db(tx).Exec(ctx, `DELETE FROM skill_versions WHERE skill_id = $1 AND version = $2`,
			skillID, version); err != nil {
			return false, fmt.Errorf("store: discard skill version %s@%d: %w", skillID, version, err)
		}
		if _, err := r.s.db(tx).Exec(ctx, `DELETE FROM skills WHERE id = $1`, skillID); err != nil {
			return false, fmt.Errorf("store: discard draft skill %s: %w", skillID, err)
		}
		return true, nil
	}
	if _, err := r.s.db(tx).Exec(ctx, `DELETE FROM skill_version_files WHERE skill_id = $1 AND version = $2`,
		skillID, version); err != nil {
		return false, fmt.Errorf("store: discard skill files %s@%d: %w", skillID, version, err)
	}
	if _, err := r.s.db(tx).Exec(ctx, `DELETE FROM skill_versions WHERE skill_id = $1 AND version = $2`,
		skillID, version); err != nil {
		return false, fmt.Errorf("store: discard skill version %s@%d: %w", skillID, version, err)
	}
	if _, err := r.s.db(tx).Exec(ctx, `
		UPDATE skills SET latest_version = $2, updated_by = $3, updated_at = $4 WHERE id = $1`,
		skillID, version-1, actorOf(actor), now); err != nil {
		return false, fmt.Errorf("store: rewind skill latest version %s: %w", skillID, err)
	}
	return false, nil
}

// ListVersions 返回全部版本元数据（不含正文），按版本号升序。
func (r *SkillRepo) ListVersions(ctx context.Context, tx pgx.Tx, skillID string) ([]SkillVersion, error) {
	rows, err := r.s.db(tx).Query(ctx,
		`SELECT `+skillVersionMetaCols+` FROM skill_versions WHERE skill_id = $1 ORDER BY version`, skillID)
	if err != nil {
		return nil, fmt.Errorf("store: list skill versions %s: %w", skillID, err)
	}
	defer rows.Close()
	var out []SkillVersion
	for rows.Next() {
		v, err := scanSkillVersion(rows, false)
		if err != nil {
			return nil, fmt.Errorf("store: scan skill version: %w", err)
		}
		out = append(out, *v)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// 先关掉版本游标：同一个 tx 连接上还要查附加文件元数据。
	rows.Close()
	byVersion, err := r.listFilesMeta(ctx, tx, skillID, nil)
	if err != nil {
		return nil, err
	}
	for i := range out {
		out[i].Files = byVersion[out[i].Version]
		if out[i].Files == nil {
			out[i].Files = []SkillFile{}
		}
	}
	return out, nil
}

// GetVersion 读一个版本的全文；不存在返回 domain.ErrNotFound。
func (r *SkillRepo) GetVersion(ctx context.Context, tx pgx.Tx, skillID string, version int) (*SkillVersion, error) {
	row := r.s.db(tx).QueryRow(ctx,
		`SELECT `+skillVersionCols+` FROM skill_versions WHERE skill_id = $1 AND version = $2`,
		skillID, version)
	v, err := scanSkillVersion(row, true)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("store: skill version %s@%d: %w", skillID, version, domain.ErrNotFound)
	}
	if err != nil {
		return nil, fmt.Errorf("store: get skill version %s@%d: %w", skillID, version, err)
	}
	byVersion, err := r.listFilesMeta(ctx, tx, skillID, &version)
	if err != nil {
		return nil, err
	}
	v.Files = byVersion[version]
	if v.Files == nil {
		v.Files = []SkillFile{}
	}
	return v, nil
}

// listFilesMeta 返回某 Skill（可选某个版本）的附加文件元数据（不含 content），按 version/path 升序。
func (r *SkillRepo) listFilesMeta(ctx context.Context, tx pgx.Tx, skillID string, version *int) (map[int][]SkillFile, error) {
	q := `SELECT skill_id, version, path, sha256, octet_length(content)
	        FROM skill_version_files WHERE skill_id = $1`
	args := []any{skillID}
	if version != nil {
		q += ` AND version = $2`
		args = append(args, *version)
	}
	q += ` ORDER BY version, path`
	rows, err := r.s.db(tx).Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("store: list skill files %s: %w", skillID, err)
	}
	defer rows.Close()
	out := map[int][]SkillFile{}
	for rows.Next() {
		var f SkillFile
		if err := rows.Scan(&f.SkillID, &f.Version, &f.Path, &f.SHA256, &f.SizeBytes); err != nil {
			return nil, fmt.Errorf("store: scan skill file: %w", err)
		}
		out[f.Version] = append(out[f.Version], f)
	}
	return out, rows.Err()
}

// GetFile 按需读取某版本的一个附加文件全文（不含 SKILL.md——SKILL.md 走 GetVersion 的 Content）。
// 不存在返回 domain.ErrNotFound。
func (r *SkillRepo) GetFile(ctx context.Context, tx pgx.Tx, skillID string, version int, path string) (*SkillFile, error) {
	row := r.s.db(tx).QueryRow(ctx, `
		SELECT skill_id, version, path, content, sha256, octet_length(content)
		  FROM skill_version_files WHERE skill_id = $1 AND version = $2 AND path = $3`,
		skillID, version, path)
	var f SkillFile
	err := row.Scan(&f.SkillID, &f.Version, &f.Path, &f.Content, &f.SHA256, &f.SizeBytes)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("store: skill file %s@%d:%s: %w", skillID, version, path, domain.ErrNotFound)
	}
	if err != nil {
		return nil, fmt.Errorf("store: get skill file %s@%d:%s: %w", skillID, version, path, err)
	}
	return &f, nil
}

// Publish 把 published_version 钉到一个已存在的版本（draft / published / deprecated 都可以）。
// 同时清掉上一轮废弃标记（审计日志保留历史）。Skill 不存在 → ErrNotFound；
// 目标版本不存在 → ErrNotFound（由复合外键兜底）。
func (r *SkillRepo) Publish(ctx context.Context, tx pgx.Tx, id string, version int, actor string) error {
	now := r.s.now()
	var publishedVersion *int
	err := r.s.db(tx).QueryRow(ctx, `
		UPDATE skills
		   SET status = 'published', published_version = $2, published_by = $3, published_at = $4,
		       deprecated_by = NULL, deprecated_at = NULL, deprecated_note = NULL,
		       updated_by = $3, updated_at = $4
		 WHERE id = $1
		 RETURNING published_version`, id, version, actorOf(actor), now).Scan(&publishedVersion)
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("store: skill %s: %w", id, domain.ErrNotFound)
	}
	if err != nil {
		if isForeignKeyViolation(err) {
			return fmt.Errorf("store: skill %s version %d: %w", id, version, domain.ErrNotFound)
		}
		return fmt.Errorf("store: publish skill %s@%d: %w", id, version, err)
	}
	// 发布即冻结：该版本此后永久不可原地修改（回滚发布旧版本也不会解锁历史版本，D-97）。
	if _, err := r.s.db(tx).Exec(ctx,
		`UPDATE skill_versions SET locked = true WHERE skill_id = $1 AND version = $2`, id, version); err != nil {
		return fmt.Errorf("store: lock published skill version %s@%d: %w", id, version, err)
	}
	return nil
}

// Deprecate 把已发布 Skill 标为 deprecated（保留 published_version 与全部版本）。
// 不存在 → ErrNotFound；当前不是 published → ErrConflict。
func (r *SkillRepo) Deprecate(ctx context.Context, tx pgx.Tx, id string, note *string, actor string) error {
	now := r.s.now()
	tag, err := r.s.db(tx).Exec(ctx, `
		UPDATE skills
		   SET status = 'deprecated', deprecated_by = $2, deprecated_at = $3, deprecated_note = $4,
		       updated_by = $2, updated_at = $3
		 WHERE id = $1 AND status = 'published'`, id, actorOf(actor), now, note)
	if err != nil {
		return fmt.Errorf("store: deprecate skill %s: %w", id, err)
	}
	if tag.RowsAffected() == 0 {
		if _, gerr := r.Get(ctx, tx, id); gerr != nil {
			return gerr
		}
		return fmt.Errorf("store: deprecate skill %s: %w", id, domain.ErrConflict)
	}
	return nil
}
