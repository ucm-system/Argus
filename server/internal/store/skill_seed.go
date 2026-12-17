package store

// 试点 Skill 种子（D-91）：skills 表为空时播种两份已发布的操作指南——
// `genet-deploy`（部署）与 `aisbench-acc-perf-sla`（测试设计）。
// 正文放在 seeds/skills/*.md（随二进制 embed）；同时若部署 YAML 库为空，
// 播一份可复制改写的 `genet-minimal.yaml` 模板（dye_seed_genet_minimal）供 Skill 的 deploy_yaml ref 引用。
//
// 种子只在表为空时执行（幂等）；之后任何修改都走正常 API（追加版本 / 发布 / 废弃），不再被种子覆盖。

import (
	"context"
	"embed"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/ucm-system/testplane/server/internal/domain"
)

//go:embed seeds/skills/*.md seeds/skills/*.sh seeds/deploy-yamls/*.yaml
var skillSeedFS embed.FS

const (
	seedActor            = "system:seed"
	seedDeployYamlID     = "dye_seed_genet_minimal"
	seedDeployYamlNote   = "最小 Genet values 模板（占位符需替换）"
	seedSkillVersionNote = "试点内容（种子首版）"
)

type skillSeedSpec struct {
	slug        string
	title       string
	summary     string
	kind        string
	owner       string
	runners     []string
	rangeText   string
	tags        []string
	file        string
	files       []seedSkillFile
	refs        []SkillRef
	useSeedYAML bool
}

type seedSkillFile struct {
	Path string
	File string
}

func strPtr(v string) *string { return &v }

func skillSeedSpecs() []skillSeedSpec {
	return []skillSeedSpec{
		{
			slug:      "genet-deploy",
			title:     "genet-deploy 部署指南：values、队列与排障",
			summary:   "genet-deploy 的部署操作知识：队列与部署窗口、service.role 与 HTTP 端口、model_path、内存与 shm 约束、提交前与排障清单、最小 values 示例及验收口径。强制校验以 runner.yaml 与提交校验为准。",
			kind:      domain.SkillKindDeploy,
			owner:     "argus-platform",
			runners:   []string{"genet-deploy"},
			rangeText: ">=1.0.22 <1.1.0",
			tags:      []string{"genet-deploy", "deploy", "values", "queue", "troubleshooting"},
			file:      "seeds/skills/genet-deploy.md",
			files: []seedSkillFile{
				{Path: "scripts/check-placeholders.sh", File: "seeds/skills/genet-deploy-check-placeholders.sh"},
			},
			refs: []SkillRef{
				{Kind: domain.SkillRefRunner, Ref: "genet-deploy@1.0.22", Label: strPtr("genet-deploy Runner 规格（强制校验与默认值）")},
				{Kind: domain.SkillRefIssue, Ref: "ucm-system/Argus#404", Label: strPtr("可版本化 Skill 管理能力")},
				{Kind: domain.SkillRefURL, Ref: "https://github.com/ucm-system/Argus/blob/main/runners/genet-deploy/README.md", Label: strPtr("行为契约、队列观测与排障")},
				{Kind: domain.SkillRefURL, Ref: "https://github.com/ucm-system/Argus/blob/main/runners/genet-deploy/CHANGELOG.md", Label: strPtr("values 编写要点与历史故障")},
			},
			useSeedYAML: true,
		},
		{
			slug:    "aisbench-acc-perf-sla",
			title:   "AISBench 测试设计指南：acc / perf / sla 的数据集、负载与结果有效性",
			summary: "面向 aisbench-acc、aisbench-perf、aisbench-sla 的测试设计与排障知识：数据集配置与数据根、样本量/并发/输出长度/超时取舍、SLA 阈值探索、退出码之外的结果有效性、mock 预期与常见失败定位。",
			kind:    domain.SkillKindTestDesign,
			owner:   "argus-platform",
			runners: []string{"aisbench-acc", "aisbench-perf", "aisbench-sla"},
			tags:    []string{"aisbench", "accuracy", "performance", "prefix-cache", "sla", "test-design"},
			file:    "seeds/skills/aisbench-test-design.md",
			refs: []SkillRef{
				{Kind: domain.SkillRefRunner, Ref: "aisbench-acc@3.0.4", Label: strPtr("acc 参数、默认值与产物契约")},
				{Kind: domain.SkillRefRunner, Ref: "aisbench-perf@3.0.4", Label: strPtr("perf/prefix 参数与负载口径")},
				{Kind: domain.SkillRefRunner, Ref: "aisbench-sla@0.8.6", Label: strPtr("SLA 搜索、降级与结果口径")},
				{Kind: domain.SkillRefIssue, Ref: "ucm-system/Argus#404", Label: strPtr("可版本化 Skill 管理能力")},
				{Kind: domain.SkillRefURL, Ref: "https://github.com/ucm-system/Argus/blob/main/runners/aisbench-perf/README.md", Label: strPtr("perf/prefix 指标口径、退出码与排障")},
				{Kind: domain.SkillRefURL, Ref: "https://github.com/ucm-system/Argus/blob/main/runners/aisbench-sla/README.md", Label: strPtr("SLA 策略、并发有效性与已知限制")},
			},
		},
	}
}

// seedSkillLibrary 在 skills 表为空时播种试点 Skill；同时当部署 YAML 库为空时播种最小 values 模板。
// 在调用方事务内执行；任何一步失败都会回滚整个种子事务。
func (s *Store) seedSkillLibrary(ctx context.Context, tx pgx.Tx) error {
	var count int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM skills`).Scan(&count); err != nil {
		return fmt.Errorf("store: seed: count skills: %w", err)
	}
	if count > 0 {
		return nil
	}
	now := s.now()

	// 部署 YAML 模板：仅当库为空时播种（已有用户数据不动），ID 固定以便 Skill ref 引用。
	hasSeedYAML := false
	var dyeCount int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM deploy_yaml_entries`).Scan(&dyeCount); err != nil {
		return fmt.Errorf("store: seed: count deploy yamls: %w", err)
	}
	if dyeCount == 0 {
		yamlBytes, err := skillSeedFS.ReadFile("seeds/deploy-yamls/genet-minimal.yaml")
		if err != nil {
			return fmt.Errorf("store: seed: read genet-minimal.yaml: %w", err)
		}
		entry := &DeployYamlEntry{
			ID: seedDeployYamlID, Seq: 1, Model: "通用模板", Framework: "vllm-ascend",
			UCM: "以镜像标签为准", MachineType: "以实际资源池为准",
			CreatedBy: seedActor, UpdatedBy: seedActor,
		}
		// Create 会按 MAX(seq)+1 取号；空表 → 1（与上面赋的 1 一致）。
		if err := s.DeployYamls.Create(ctx, tx, entry); err != nil {
			return fmt.Errorf("store: seed: create deploy yaml template: %w", err)
		}
		version := &DeployYamlVersion{
			EntryID: entry.ID, Yaml: string(yamlBytes), Note: strPtr(seedDeployYamlNote), CreatedBy: seedActor,
		}
		if err := s.DeployYamls.AppendVersion(ctx, tx, version); err != nil {
			return fmt.Errorf("store: seed: append deploy yaml template: %w", err)
		}
		// D-92：新建条目只是未发布候选，种子模板需要显式发布后才对 Agent / 提交页可见。
		if err := s.DeployYamls.Publish(ctx, tx, entry.ID, version.Version, seedActor); err != nil {
			return fmt.Errorf("store: seed: publish deploy yaml template: %w", err)
		}
		hasSeedYAML = true
	} else {
		// 表非空：如果固定 ID 的模板恰好已存在（例如上一次种子部分环境），仍允许引用。
		if err := tx.QueryRow(ctx,
			`SELECT count(*) FROM deploy_yaml_entries WHERE id = $1 AND archived_at IS NULL`,
			seedDeployYamlID).Scan(&count); err != nil {
			return fmt.Errorf("store: seed: probe seed deploy yaml: %w", err)
		}
		hasSeedYAML = count > 0
	}

	for _, spec := range skillSeedSpecs() {
		contentBytes, err := skillSeedFS.ReadFile(spec.file)
		if err != nil {
			return fmt.Errorf("store: seed: read skill content %s: %w", spec.file, err)
		}
		content := string(contentBytes)
		if !domain.HasSkillFrontmatter(content) {
			// D-93：种子正文是 Markdown；播种时按平台元数据补齐规范 frontmatter（name=slug / description=summary）。
			content = domain.BuildSkillMarkdown(content, spec.slug, spec.summary, spec.owner, spec.kind)
		}
		refs := append([]SkillRef(nil), spec.refs...)
		if spec.useSeedYAML && hasSeedYAML {
			refs = append([]SkillRef{{Kind: domain.SkillRefDeployYaml, Ref: seedDeployYamlID,
				Label: strPtr("最小 Genet values 模板")}}, refs...)
		}
		var rangePtr *string
		if spec.rangeText != "" {
			rangePtr = strPtr(spec.rangeText)
		}
		skill := &Skill{
			ID: NewSkillID(now), Slug: spec.slug, Title: spec.title, Summary: spec.summary,
			Kind: spec.kind, Status: domain.SkillStatusDraft, Owner: spec.owner,
			Runners: spec.runners, RunnerVersionRange: rangePtr, Tags: spec.tags,
			CreatedBy: seedActor, UpdatedBy: seedActor,
		}
		if err := s.Skills.Create(ctx, tx, skill); err != nil {
			return fmt.Errorf("store: seed: create skill %s: %w", spec.slug, err)
		}
		version := &SkillVersion{
			SkillID: skill.ID, Content: content, Refs: refs,
			Note: strPtr(seedSkillVersionNote), CreatedBy: seedActor,
		}
		for _, sf := range spec.files {
			fileBytes, err := skillSeedFS.ReadFile(sf.File)
			if err != nil {
				return fmt.Errorf("store: seed: read skill file %s: %w", sf.File, err)
			}
			version.Files = append(version.Files, SkillFile{Path: sf.Path, Content: string(fileBytes)})
		}
		if err := s.Skills.AppendVersion(ctx, tx, version); err != nil {
			return fmt.Errorf("store: seed: append skill version %s: %w", spec.slug, err)
		}
		if err := s.Skills.Publish(ctx, tx, skill.ID, version.Version, seedActor); err != nil {
			return fmt.Errorf("store: seed: publish skill %s: %w", spec.slug, err)
		}
	}
	return nil
}
