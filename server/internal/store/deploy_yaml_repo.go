package store

// 部署 YAML 库（D-89；views/03 §3.2 的 deploy_yaml_entries / deploy_yaml_versions）。
//
// 语义要点：
//   - yaml 原文对平台不透明：store 只存原文与 sha256，不解析；
//   - 发布过的版本永久不可变（locked）；只有最新且未发布过的草稿版本可原地替换或丢弃（D-99）；
//     非最新 / 已发布历史版本没有改写 / 删除路径；
//   - 条目删除是归档（archived_at 置位），行与全部版本保留；
//   - seq 是稳定序号：创建时取 max+1（事务级 advisory lock 串行化），归档不重排、不复用。

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
)

// deployYamlSeqLockKey 是"取下一个 seq"的串行化锁键（pg_advisory_xact_lock）。
// 只在创建条目时用；库是低频写资源，串行化的代价可以忽略。
const deployYamlSeqLockKey int64 = 8907001

// DeployYamlRepo 是部署 YAML 库的仓储。
type DeployYamlRepo struct{ s *Store }

// DeployYamlEntry 是 deploy_yaml_entries 的一行（条目元数据；不含 yaml 正文）。
type DeployYamlEntry struct {
	ID            string
	Seq           int
	Model         string
	Framework     string
	UCM           string
	MachineType   string
	LatestVersion int
	// HasUnpublishedCandidate 为 true 表示最新版本尚未发布过（locked=false），即存在未发布候选；
	// 不能简单用 latest_version > published_version 判断（回滚发布旧版本后，最新版本可能已锁定）。
	HasUnpublishedCandidate bool
	// D-92 发布态（与 Skill 库对齐）：published_version 指向对 Agent / 提交页生效的版本；
	// 从未发布过 / 仅草稿为 nil。追加版本只推进 LatestVersion，不自动改这里。
	PublishedVersion *int
	PublishedBy      *string
	PublishedAt      *time.Time
	CreatedBy        string
	CreatedAt        time.Time
	UpdatedBy        string
	UpdatedAt        time.Time
	ArchivedAt       *time.Time
}

// DeployYamlVersion 是 deploy_yaml_versions 的一行。
// ListVersions 只回元数据（Yaml 为空，SizeBytes 由 octet_length 现算）；GetVersion 回全文。
type DeployYamlVersion struct {
	EntryID   string
	Version   int
	Yaml      string
	Note      *string
	SHA256    string
	SizeBytes int
	// Locked 为 true 表示曾发布过、永久不可修改/丢弃；最新未发布版本可替换或丢弃（D-99）。
	Locked    bool
	CreatedBy string
	CreatedAt time.Time
}

const deployYamlEntryCols = `id, seq, model, framework, ucm, machine_type, latest_version,
	published_version, published_by, published_at,
	created_by, created_at, updated_by, updated_at, archived_at`

const deployYamlEntrySelectCols = deployYamlEntryCols + `,
	COALESCE((SELECT NOT v.locked FROM deploy_yaml_versions v
	           WHERE v.entry_id = deploy_yaml_entries.id AND v.version = deploy_yaml_entries.latest_version), false)`

const deployYamlVersionMetaCols = `entry_id, version, note, sha256, octet_length(yaml), locked, created_by, created_at`

const deployYamlVersionCols = `entry_id, version, yaml, note, sha256, octet_length(yaml), locked, created_by, created_at`

func scanDeployYamlEntry(row interface{ Scan(...any) error }) (*DeployYamlEntry, error) {
	var e DeployYamlEntry
	if err := row.Scan(&e.ID, &e.Seq, &e.Model, &e.Framework, &e.UCM, &e.MachineType,
		&e.LatestVersion, &e.PublishedVersion, &e.PublishedBy, &e.PublishedAt,
		&e.CreatedBy, &e.CreatedAt, &e.UpdatedBy, &e.UpdatedAt, &e.ArchivedAt, &e.HasUnpublishedCandidate); err != nil {
		return nil, err
	}
	e.CreatedAt = e.CreatedAt.UTC()
	e.UpdatedAt = e.UpdatedAt.UTC()
	if e.ArchivedAt != nil {
		utc := e.ArchivedAt.UTC()
		e.ArchivedAt = &utc
	}
	if e.PublishedAt != nil {
		utc := e.PublishedAt.UTC()
		e.PublishedAt = &utc
	}
	return &e, nil
}

func scanDeployYamlVersion(row interface{ Scan(...any) error }) (*DeployYamlVersion, error) {
	var v DeployYamlVersion
	if err := row.Scan(&v.EntryID, &v.Version, &v.Yaml, &v.Note, &v.SHA256, &v.SizeBytes,
		&v.Locked, &v.CreatedBy, &v.CreatedAt); err != nil {
		return nil, err
	}
	v.CreatedAt = v.CreatedAt.UTC()
	return &v, nil
}

func scanDeployYamlVersionMeta(row interface{ Scan(...any) error }) (*DeployYamlVersion, error) {
	var v DeployYamlVersion
	if err := row.Scan(&v.EntryID, &v.Version, &v.Note, &v.SHA256, &v.SizeBytes,
		&v.Locked, &v.CreatedBy, &v.CreatedAt); err != nil {
		return nil, err
	}
	v.CreatedAt = v.CreatedAt.UTC()
	return &v, nil
}

// NewDeployYamlEntryID 生成 dye_<unixNano>_<12hex>（不透明，03 §3.1 同款形态）。
func NewDeployYamlEntryID(now time.Time) string {
	return fmt.Sprintf("dye_%d_%s", now.UnixNano(), randomID(12))
}

// List 返回未归档的条目，按 seq 升序（列表页按序号展示）。
func (r *DeployYamlRepo) List(ctx context.Context, tx pgx.Tx) ([]DeployYamlEntry, error) {
	rows, err := r.s.db(tx).Query(ctx,
		`SELECT `+deployYamlEntrySelectCols+` FROM deploy_yaml_entries WHERE archived_at IS NULL ORDER BY seq`)
	if err != nil {
		return nil, fmt.Errorf("store: list deploy yaml entries: %w", err)
	}
	defer rows.Close()
	var out []DeployYamlEntry
	for rows.Next() {
		e, err := scanDeployYamlEntry(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan deploy yaml entry: %w", err)
		}
		out = append(out, *e)
	}
	return out, rows.Err()
}

// Get 读一条未归档的条目；不存在或已归档返回包装 domain.ErrNotFound 的错误。
func (r *DeployYamlRepo) Get(ctx context.Context, tx pgx.Tx, id string) (*DeployYamlEntry, error) {
	row := r.s.db(tx).QueryRow(ctx,
		`SELECT `+deployYamlEntrySelectCols+` FROM deploy_yaml_entries WHERE id = $1 AND archived_at IS NULL`, id)
	e, err := scanDeployYamlEntry(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("store: deploy yaml entry %s: %w", id, domain.ErrNotFound)
	}
	if err != nil {
		return nil, fmt.Errorf("store: get deploy yaml entry %s: %w", id, err)
	}
	return e, nil
}

// Create 插入一条条目：ID 缺省时生成，seq 取当前最大值 +1（稳定序号）。
func (r *DeployYamlRepo) Create(ctx context.Context, tx pgx.Tx, e *DeployYamlEntry) error {
	now := r.s.now()
	if e.ID == "" {
		e.ID = NewDeployYamlEntryID(now)
	}
	// 并发创建时 max+1 会撞 UNIQUE(seq)：用事务级 advisory lock 把"取号"串行化。
	if _, err := r.s.db(tx).Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, deployYamlSeqLockKey); err != nil {
		return fmt.Errorf("store: lock deploy yaml seq: %w", err)
	}
	if err := r.s.db(tx).QueryRow(ctx,
		`SELECT COALESCE(MAX(seq), 0) + 1 FROM deploy_yaml_entries`).Scan(&e.Seq); err != nil {
		return fmt.Errorf("store: next deploy yaml seq: %w", err)
	}
	if _, err := r.s.db(tx).Exec(ctx, `
		INSERT INTO deploy_yaml_entries (id, seq, model, framework, ucm, machine_type, latest_version,
		                                 created_by, created_at, updated_by, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8, $9)`,
		e.ID, e.Seq, e.Model, e.Framework, e.UCM, e.MachineType, e.LatestVersion,
		actorOf(e.CreatedBy), now); err != nil {
		if isUniqueViolation(err) {
			return fmt.Errorf("store: deploy yaml entry %s: %w", e.ID, domain.ErrConflict)
		}
		return fmt.Errorf("store: create deploy yaml entry %s: %w", e.ID, err)
	}
	e.CreatedAt, e.UpdatedAt = now, now
	e.CreatedBy, e.UpdatedBy = actorOf(e.CreatedBy), actorOf(e.CreatedBy)
	e.HasUnpublishedCandidate = true
	return nil
}

// UpdateMeta 只改元数据（yaml 版本不可改）；条目不存在或已归档返回 domain.ErrNotFound。
func (r *DeployYamlRepo) UpdateMeta(ctx context.Context, tx pgx.Tx, e *DeployYamlEntry) error {
	now := r.s.now()
	tag, err := r.s.db(tx).Exec(ctx, `
		UPDATE deploy_yaml_entries
		   SET model = $2, framework = $3, ucm = $4, machine_type = $5, updated_by = $6, updated_at = $7
		 WHERE id = $1 AND archived_at IS NULL`,
		e.ID, e.Model, e.Framework, e.UCM, e.MachineType, actorOf(e.UpdatedBy), now)
	if err != nil {
		return fmt.Errorf("store: update deploy yaml entry %s: %w", e.ID, err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("store: deploy yaml entry %s: %w", e.ID, domain.ErrNotFound)
	}
	e.UpdatedAt = now
	e.UpdatedBy = actorOf(e.UpdatedBy)
	return nil
}

// Archive 归档一条条目（软删）：行与全部版本保留，列表不再返回。
func (r *DeployYamlRepo) Archive(ctx context.Context, tx pgx.Tx, id, actor string) error {
	now := r.s.now()
	tag, err := r.s.db(tx).Exec(ctx, `
		UPDATE deploy_yaml_entries
		   SET archived_at = $2, updated_by = $3, updated_at = $2
		 WHERE id = $1 AND archived_at IS NULL`, id, now, actorOf(actor))
	if err != nil {
		return fmt.Errorf("store: archive deploy yaml entry %s: %w", id, err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("store: deploy yaml entry %s: %w", id, domain.ErrNotFound)
	}
	return nil
}

// AppendVersion 追加一个**不可变**版本：版本号 = 条目 latest_version + 1（同事务内回写）。
// 条目不存在或已归档返回 domain.ErrNotFound；SHA256 由 yaml 原文现算并回填。
func (r *DeployYamlRepo) AppendVersion(ctx context.Context, tx pgx.Tx, v *DeployYamlVersion) error {
	now := r.s.now()
	if err := r.s.db(tx).QueryRow(ctx, `
		UPDATE deploy_yaml_entries
		   SET latest_version = latest_version + 1, updated_by = $2, updated_at = $3
		 WHERE id = $1 AND archived_at IS NULL
		 RETURNING latest_version`, v.EntryID, actorOf(v.CreatedBy), now).Scan(&v.Version); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("store: deploy yaml entry %s: %w", v.EntryID, domain.ErrNotFound)
		}
		return fmt.Errorf("store: bump deploy yaml version %s: %w", v.EntryID, err)
	}
	sum := sha256.Sum256([]byte(v.Yaml))
	v.SHA256 = hex.EncodeToString(sum[:])
	if _, err := r.s.db(tx).Exec(ctx, `
		INSERT INTO deploy_yaml_versions (entry_id, version, yaml, note, sha256, created_by, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7)`,
		v.EntryID, v.Version, v.Yaml, v.Note, v.SHA256, actorOf(v.CreatedBy), now); err != nil {
		if isUniqueViolation(err) {
			return fmt.Errorf("store: deploy yaml version %s@%d: %w", v.EntryID, v.Version, domain.ErrConflict)
		}
		return fmt.Errorf("store: append deploy yaml version %s@%d: %w", v.EntryID, v.Version, err)
	}
	v.CreatedAt = now
	v.CreatedBy = actorOf(v.CreatedBy)
	v.SizeBytes = len(v.Yaml)
	return nil
}

// UpdateDraftVersion 原地替换最新且从未发布过的 yaml 版本（D-99）。
// yaml / note / sha256 更新；created_by / created_at 保持首次创建值；条目 updated_by / updated_at 更新。
// 已发布过（locked）或非最新版本返回 domain.ErrConflict；条目或版本不存在返回 domain.ErrNotFound。
func (r *DeployYamlRepo) UpdateDraftVersion(ctx context.Context, tx pgx.Tx, v *DeployYamlVersion, actor string) error {
	now := r.s.now()
	sum := sha256.Sum256([]byte(v.Yaml))
	v.SHA256 = hex.EncodeToString(sum[:])
	v.SizeBytes = len(v.Yaml)
	// 锁顺序统一为父条目 → 版本行（与 DiscardDraftVersion / Publish 一致），避免并发 PUT 与发布/丢弃死锁；
	// 在持有父行锁后重新校验 latest / locked，不能依据事务外读到的旧快照改写已发布或已非最新的版本。
	var latest int
	err := r.s.db(tx).QueryRow(ctx, `
		SELECT latest_version FROM deploy_yaml_entries
		 WHERE id = $1 AND archived_at IS NULL FOR UPDATE`, v.EntryID).Scan(&latest)
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("store: deploy yaml version %s@%d: %w", v.EntryID, v.Version, domain.ErrNotFound)
	}
	if err != nil {
		return fmt.Errorf("store: lock deploy yaml entry %s: %w", v.EntryID, err)
	}
	var locked bool
	err = r.s.db(tx).QueryRow(ctx, `
		SELECT locked FROM deploy_yaml_versions
		 WHERE entry_id = $1 AND version = $2 FOR UPDATE`, v.EntryID, v.Version).Scan(&locked)
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("store: deploy yaml version %s@%d: %w", v.EntryID, v.Version, domain.ErrNotFound)
	}
	if err != nil {
		return fmt.Errorf("store: lock deploy yaml version %s@%d: %w", v.EntryID, v.Version, err)
	}
	if locked || latest != v.Version {
		return fmt.Errorf("store: deploy yaml version %s@%d is locked or not latest: %w", v.EntryID, v.Version, domain.ErrConflict)
	}
	if _, err := r.s.db(tx).Exec(ctx, `
		UPDATE deploy_yaml_versions SET yaml = $3, note = $4, sha256 = $5
		 WHERE entry_id = $1 AND version = $2`,
		v.EntryID, v.Version, v.Yaml, v.Note, v.SHA256); err != nil {
		return fmt.Errorf("store: update deploy yaml version %s@%d: %w", v.EntryID, v.Version, err)
	}
	if _, err := r.s.db(tx).Exec(ctx, `UPDATE deploy_yaml_entries SET updated_by = $2, updated_at = $3 WHERE id = $1`,
		v.EntryID, actorOf(actor), now); err != nil {
		return fmt.Errorf("store: touch deploy yaml entry %s after version update: %w", v.EntryID, err)
	}
	return nil
}

// DiscardDraftVersion 丢弃最新且从未发布过的版本（D-99）：
//   - latest_version > 1：删除该版本行，latest_version 回退 1，保留更早版本（含已发布版本）；
//   - latest_version = 1：这是未发布条目的唯一草稿版本，丢弃 = 归档整个条目（行与版本保留，列表不再显示）。
//
// 已发布过（locked）或非最新版本返回 domain.ErrConflict；条目或版本不存在返回 domain.ErrNotFound。
// 返回 archivedEntry=true 表示整个条目被归档（latest_version=1 的情况）。
func (r *DeployYamlRepo) DiscardDraftVersion(ctx context.Context, tx pgx.Tx, entryID string, version int, actor string) (archivedEntry bool, err error) {
	now := r.s.now()
	var latest int
	var published *int
	err = r.s.db(tx).QueryRow(ctx, `
		SELECT latest_version, published_version
		  FROM deploy_yaml_entries
		 WHERE id = $1 AND archived_at IS NULL
		   FOR UPDATE`, entryID).Scan(&latest, &published)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("store: deploy yaml entry %s: %w", entryID, domain.ErrNotFound)
	}
	if err != nil {
		return false, fmt.Errorf("store: lock deploy yaml entry %s: %w", entryID, err)
	}
	if version != latest {
		return false, fmt.Errorf("store: deploy yaml version %s@%d is not latest: %w", entryID, version, domain.ErrConflict)
	}
	var locked bool
	err = r.s.db(tx).QueryRow(ctx, `
		SELECT locked FROM deploy_yaml_versions WHERE entry_id = $1 AND version = $2 FOR UPDATE`,
		entryID, version).Scan(&locked)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("store: deploy yaml version %s@%d: %w", entryID, version, domain.ErrNotFound)
	}
	if err != nil {
		return false, fmt.Errorf("store: inspect deploy yaml version %s@%d: %w", entryID, version, err)
	}
	if locked {
		return false, fmt.Errorf("store: deploy yaml version %s@%d is locked: %w", entryID, version, domain.ErrConflict)
	}
	if latest == 1 {
		// 唯一个草稿版本：归档条目（软删），保留行与版本供审计；不再保留“无版本的空条目”。
		if published != nil {
			return false, fmt.Errorf("store: deploy yaml entry %s has published version: %w", entryID, domain.ErrConflict)
		}
		if _, err := r.s.db(tx).Exec(ctx, `
			UPDATE deploy_yaml_entries
			   SET archived_at = $2, updated_by = $3, updated_at = $2
			 WHERE id = $1`, entryID, now, actorOf(actor)); err != nil {
			return false, fmt.Errorf("store: archive draft deploy yaml entry %s: %w", entryID, err)
		}
		return true, nil
	}
	if _, err := r.s.db(tx).Exec(ctx, `
		DELETE FROM deploy_yaml_versions WHERE entry_id = $1 AND version = $2`,
		entryID, version); err != nil {
		return false, fmt.Errorf("store: discard deploy yaml version %s@%d: %w", entryID, version, err)
	}
	if _, err := r.s.db(tx).Exec(ctx, `
		UPDATE deploy_yaml_entries
		   SET latest_version = $2, updated_by = $3, updated_at = $4
		 WHERE id = $1`, entryID, version-1, actorOf(actor), now); err != nil {
		return false, fmt.Errorf("store: rewind deploy yaml latest version %s: %w", entryID, err)
	}
	return false, nil
}

// Publish 把 published_version 钉到一个已存在的版本（D-92）：
// 新建条目 / 追加版本都是未发布候选；可发布旧版本（回滚）；归档条目不可发布。
// 条目不存在或已归档 → ErrNotFound；目标版本不存在由复合外键兜底（同样映射 ErrNotFound）。
func (r *DeployYamlRepo) Publish(ctx context.Context, tx pgx.Tx, id string, version int, actor string) error {
	now := r.s.now()
	var publishedVersion *int
	err := r.s.db(tx).QueryRow(ctx, `
		UPDATE deploy_yaml_entries
		   SET published_version = $2, published_by = $3, published_at = $4,
		       updated_by = $3, updated_at = $4
		 WHERE id = $1 AND archived_at IS NULL
		 RETURNING published_version`, id, version, actorOf(actor), now).Scan(&publishedVersion)
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("store: deploy yaml entry %s: %w", id, domain.ErrNotFound)
	}
	if err != nil {
		if isForeignKeyViolation(err) {
			return fmt.Errorf("store: deploy yaml version %s@%d: %w", id, version, domain.ErrNotFound)
		}
		return fmt.Errorf("store: publish deploy yaml version %s@%d: %w", id, version, err)
	}
	// 发布即永久冻结：回滚发布不会解锁历史版本（D-99）。
	if _, err := r.s.db(tx).Exec(ctx,
		`UPDATE deploy_yaml_versions SET locked = true WHERE entry_id = $1 AND version = $2`, id, version); err != nil {
		return fmt.Errorf("store: lock published deploy yaml version %s@%d: %w", id, version, err)
	}
	return nil
}

// ListVersions 返回条目的全部版本元数据（不含 yaml 正文），按版本号升序。
func (r *DeployYamlRepo) ListVersions(ctx context.Context, tx pgx.Tx, entryID string) ([]DeployYamlVersion, error) {
	rows, err := r.s.db(tx).Query(ctx,
		`SELECT `+deployYamlVersionMetaCols+` FROM deploy_yaml_versions WHERE entry_id = $1 ORDER BY version`, entryID)
	if err != nil {
		return nil, fmt.Errorf("store: list deploy yaml versions %s: %w", entryID, err)
	}
	defer rows.Close()
	var out []DeployYamlVersion
	for rows.Next() {
		v, err := scanDeployYamlVersionMeta(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan deploy yaml version: %w", err)
		}
		out = append(out, *v)
	}
	return out, rows.Err()
}

// GetVersion 读一个版本的全文；不存在返回 domain.ErrNotFound。
func (r *DeployYamlRepo) GetVersion(ctx context.Context, tx pgx.Tx, entryID string, version int) (*DeployYamlVersion, error) {
	row := r.s.db(tx).QueryRow(ctx,
		`SELECT `+deployYamlVersionCols+` FROM deploy_yaml_versions WHERE entry_id = $1 AND version = $2`,
		entryID, version)
	v, err := scanDeployYamlVersion(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("store: deploy yaml version %s@%d: %w", entryID, version, domain.ErrNotFound)
	}
	if err != nil {
		return nil, fmt.Errorf("store: get deploy yaml version %s@%d: %w", entryID, version, err)
	}
	return v, nil
}
