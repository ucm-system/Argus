package store

// UserProfileRepo 是 user_profiles 表（issue #322：身份继续用工号，UI 展示 IdP 姓名）。
//
// 语义要点：
//   - 只做展示，不参与鉴权：RBAC / 白名单（AG_ADMIN_USERS / AG_ROLE_MAP）仍只匹配
//     subject（工号），重名与伪造都不影响权限；
//   - 写入点 = 登录成功时 upsert（ON CONFLICT 更新 display_name 与 updated_at）；
//     IdP 没给姓名（display 为空或等于 subject）时不写，避免无意义的重复值；
//   - 读取点 = GET /api/v1/users（viewer+，提交人列/筛选下拉要显示别人的姓名）；
//     不回 email（避免 PII 面无谓扩大）；
//   - 不做历史回填：老任务的提交人等当事人下次登录自然补齐（issue #322 明确不做）。

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

// UserProfileRepo 是 user_profiles 表的读写仓库（挂 Store 门面：Store.UserProfiles）。
type UserProfileRepo struct{ s *Store }

// UserProfile 是 user_profiles 的一行。
type UserProfile struct {
	Sub         string // IdP subject（工号）
	DisplayName string // IdP 给的姓名（不覆盖、不猜测）
	Email       string // IdP 给的邮箱（issue #334：命名 slug 与审计的来源；可为空）
}

// UpsertProfile 登录成功时写入/刷新展示名与邮箱（issue #334：email 供命名 slug 与
// 审计，不进 API 响应）。display 需已由调用方判空与判异（display == subject 时不调用
// 本方法）；email 可为空（IdP 没给/历史会话）。
func (r *UserProfileRepo) UpsertProfile(ctx context.Context, tx pgx.Tx, sub, display, email string) error {
	sub = strings.TrimSpace(sub)
	display = strings.TrimSpace(display)
	if sub == "" || display == "" {
		return nil // 无内容不写（调用方多半已过滤，防御性兜底）
	}
	if len(display) > 200 {
		display = display[:200] // 与 user_profiles_name_ck 对齐（issue #322 的 200 上限）
	}
	email = strings.TrimSpace(email)
	if email != "" && len(email) > 320 {
		email = email[:320]
	}
	_, err := r.s.db(tx).Exec(ctx, `
		INSERT INTO user_profiles (sub, display_name, email, updated_at)
		VALUES ($1, $2, $3, now())
		ON CONFLICT (sub) DO UPDATE
		  SET display_name = EXCLUDED.display_name, email = EXCLUDED.email, updated_at = now()`,
		sub, display, nullableText(email))
	if err != nil {
		return fmt.Errorf("store: upsert user profile: %w", err)
	}
	return nil
}

// ListProfiles 返回展示名目录（默认全量；subs 非空时限定）。按 sub 排序保证稳定。
func (r *UserProfileRepo) ListProfiles(ctx context.Context, tx pgx.Tx, subs []string) ([]UserProfile, error) {
	var rows pgx.Rows
	var err error
	if len(subs) > 0 {
		rows, err = r.s.db(tx).Query(ctx, `
			SELECT sub, display_name FROM user_profiles
			 WHERE sub = ANY($1) ORDER BY sub`, subs)
	} else {
		rows, err = r.s.db(tx).Query(ctx, `
			SELECT sub, display_name FROM user_profiles ORDER BY sub`)
	}
	if err != nil {
		return nil, fmt.Errorf("store: list user profiles: %w", err)
	}
	defer rows.Close()
	out := []UserProfile{}
	for rows.Next() {
		var p UserProfile
		if err := rows.Scan(&p.Sub, &p.DisplayName); err != nil {
			return nil, fmt.Errorf("store: scan user profile: %w", err)
		}
		out = append(out, p)
	}
	return out, rows.Err()
}
