// values-check —— genet-deploy values 预检的 YAML 子集解析器（issue #244）。
//
// 镜像里只有 bash/curl/jq（alpine 最小面），没有 YAML 库；run.sh 的行级启发式
// 会把「service 块里嵌套的 annotations.role」「角色脚本体（| 块标量）里的 role:
// 字样」误当 service.role 已声明——预检放行后部署依然空转。本工具在 Docker
// 构建期编译进镜像（多阶段，纯标准库零第三方依赖，不引入"构建期联网拉模块"
// 的供应链面），对 values 做**受限 YAML 子集**的精确解析。
//
// 支持的子集（uc-stack / pd values 实际用到的形态）：
//   - 缩进块映射 / 块列表（含列表项为映射的 roles[] 形态）
//   - 块标量 |、|-、|+、>、>-（脚本体；内容原样保留，其中的 key: 字样不参与解析）
//   - 单行 flow 集合 {…} / […]（可跨行拼接括号）
//   - 注释（整行与行尾 #）、引号标量、--- 多文档（只取第一份）
//
// 明确不支持（输出 ok=false，run.sh 回退行级启发式，不会误杀）：锚点/别名/&/*、
// 标签 !、复杂键 ?、制表符缩进。
//
// 用法：
//
//	values-check <values.yaml>            # 输出预检事实 JSON（见 facts）
//	values-check --self-test              # 内置向量自检（CI/冒烟用，退出码表达结果）
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
)

// ---- 解析产物：最小文档模型（保序）----

const (
	kindScalar = 0
	kindMap    = 1
	kindSeq    = 2
)

type node struct {
	kind   int
	scalar string
	keys   []string
	vals   []*node
	items  []*node
}

func (n *node) mapGet(key string) (*node, bool) {
	if n == nil || n.kind != kindMap {
		return nil, false
	}
	for i, k := range n.keys {
		if k == key {
			return n.vals[i], true
		}
	}
	return nil, false
}

func (n *node) scalarStr() string {
	if n == nil || n.kind != kindScalar {
		return ""
	}
	return n.scalar
}

// ---- 行级预处理 ----

type line struct {
	raw                string // 去掉行尾 \r
	body               string // 去掉缩进后的内容
	indent             int    // 空格缩进数（tab 视为不支持）
	isBlank, isComment bool
}

func classify(raw string) line {
	l := line{raw: strings.TrimRight(raw, "\r")}
	i := 0
	for i < len(l.raw) && l.raw[i] == ' ' {
		i++
	}
	l.indent = i
	l.body = l.raw[i:]
	trimmed := strings.TrimSpace(l.body)
	if trimmed == "" {
		l.isBlank = true
	} else if strings.HasPrefix(trimmed, "#") {
		l.isComment = true
	}
	return l
}

// stripComment 去掉行尾注释（# 前必须有空白；引号内的 # 不算）。
func stripComment(s string) string {
	inS, inD := false, false
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\'':
			if !inD {
				inS = !inS
			}
		case '"':
			if !inS {
				inD = !inD
			}
		case '#':
			if !inS && !inD && i > 0 && (s[i-1] == ' ' || s[i-1] == '\t') {
				return strings.TrimRight(s[:i], " \t")
			}
		}
	}
	return s
}

// ---- 解析器 ----

type parseError struct{ msg string }

func (e *parseError) Error() string { return e.msg }

type parser struct {
	lines []line
	i     int
}

// parseFirstDoc 只解析第一份文档（遇到顶层 --- 结束；--- 之前的注释/空行跳过）。
func parseFirstDoc(raw string) (*node, error) {
	var lines []line
	for _, r := range strings.Split(raw, "\n") {
		l := classify(r)
		if strings.HasPrefix(l.raw, "\t") {
			return nil, &parseError{"YAML 使用了制表符缩进（子集不支持）"}
		}
		lines = append(lines, l)
	}
	p := &parser{lines: lines}
	p.skipIgnorable()
	if p.i < len(p.lines) && strings.TrimRight(p.lines[p.i].raw, " ") == "---" {
		p.i++
	}
	p.skipIgnorable()
	if p.atEnd() {
		return &node{kind: kindMap}, nil
	}
	root, err := p.parseBlock(p.lines[p.i].indent)
	if err != nil {
		return nil, err
	}
	// 关键（issue #303）：解析器只支持 YAML 子集；如果还有非空行没被消费，说明
	// 遇到了不支持的结构（锚点/别名、异常缩进……）。以前这里静默返回半截文档 +
	// ok:true，run.sh 会把「没解析到 service.role」当成「values 没写」而误杀。
	// 现在统一 ok=false，run.sh 回退行级启发式，不会把合法 values 判死。
	p.skipIgnorable()
	if !p.atEnd() {
		l := p.lines[p.i]
		return nil, &parseError{fmt.Sprintf(
			"YAML 结构不在支持子集内（第 %d 行未解析：%q；锚点/别名与非常规缩进不支持）",
			p.i+1, strings.TrimSpace(l.raw))}
	}
	return root, nil
}

func (p *parser) skipIgnorable() {
	// 注意：顶层 "---"（文档分隔）不在这里跳——它是 atEnd 的文档结束信号，
	// 这里吃了它就会把第二份文档并进第一份（自检向量「多文档」抓过这个 bug）。
	for p.i < len(p.lines) {
		l := p.lines[p.i]
		if l.isBlank || l.isComment || (l.indent == 0 && strings.HasPrefix(l.body, "...")) {
			p.i++
			continue
		}
		return
	}
}

// atEnd 报告游标是否越出当前文档（遇到顶层 --- 或文档尾）。
func (p *parser) atEnd() bool {
	if p.i >= len(p.lines) {
		return true
	}
	return strings.TrimRight(p.lines[p.i].raw, " ") == "---" && p.lines[p.i].indent == 0
}

// parseBlock 解析一个缩进层级下的映射或序列。
func (p *parser) parseBlock(indent int) (*node, error) {
	p.skipIgnorable()
	if p.atEnd() {
		return &node{kind: kindScalar}, nil
	}
	if p.lines[p.i].indent != indent {
		return &node{kind: kindScalar}, nil
	}
	if strings.HasPrefix(p.lines[p.i].body, "- ") || p.lines[p.i].body == "-" {
		return p.parseSeq(indent)
	}
	return p.parseMap(indent)
}

func (p *parser) parseSeq(indent int) (*node, error) {
	n := &node{kind: kindSeq}
	for {
		p.skipIgnorable()
		if p.atEnd() || p.lines[p.i].indent != indent {
			return n, nil
		}
		l := p.lines[p.i]
		if !(strings.HasPrefix(l.body, "- ") || l.body == "-") {
			return n, nil
		}
		p.i++
		if l.body == "-" {
			child, err := p.parseBlock(indent + 1)
			if err != nil {
				return nil, err
			}
			n.items = append(n.items, child)
			continue
		}
		// "- key: v" 形态："- " 之后的首键行按条目映射首行处理（有效缩进 = indent+2）。
		item, err := p.parseItemMap(indent+2, stripComment(strings.TrimPrefix(l.body, "- ")))
		if err != nil {
			return nil, err
		}
		n.items = append(n.items, item)
	}
}

// parseItemMap 解析「列表项为映射」：first 是 "- " 之后的首键行文本，firstIndent
// 是它的有效缩进；后续同条目的键行缩进 == firstIndent。
func (p *parser) parseItemMap(firstIndent int, first string) (*node, error) {
	n := &node{kind: kindMap}
	rest := first
	for {
		if isAnchorOrAlias(rest) {
			return nil, &parseError{"YAML 锚点/别名（&/*）不在支持子集内（issue #303）"}
		}
		key, val, hasColon := splitKey(rest)
		if !hasColon {
			return &node{kind: kindScalar, scalar: strings.TrimSpace(stripComment(rest))}, nil
		}
		k := unquote(strings.TrimSpace(key))
		v, err := p.valueFor(firstIndent, val)
		if err != nil {
			return nil, err
		}
		n.keys = append(n.keys, k)
		n.vals = append(n.vals, v)
		save := p.i
		p.skipIgnorable()
		if p.atEnd() || p.lines[p.i].indent != firstIndent {
			p.i = save
			return n, nil
		}
		if strings.HasPrefix(p.lines[p.i].body, "- ") {
			p.i = save
			return n, nil
		}
		rest = p.lines[p.i].body
		p.i++
	}
}

func (p *parser) parseMap(indent int) (*node, error) {
	n := &node{kind: kindMap}
	for {
		p.skipIgnorable()
		if p.atEnd() || p.lines[p.i].indent != indent {
			return n, nil
		}
		l := p.lines[p.i]
		if strings.HasPrefix(l.body, "- ") {
			return n, nil
		}
		key, val, hasColon := splitKey(l.body)
		if !hasColon {
			return n, nil
		}
		p.i++
		k := unquote(strings.TrimSpace(key))
		v, err := p.valueFor(indent, val)
		if err != nil {
			return nil, err
		}
		n.keys = append(n.keys, k)
		n.vals = append(n.vals, v)
	}
}

// isSeqItem 报告一行 body 是否是块序列项（"- " 或单独的 "-"）。
func isSeqItem(body string) bool {
	return body == "-" || strings.HasPrefix(body, "- ")
}

// isAnchorOrAlias 报告标量是否以 YAML 锚点 / 别名标记开头（&name / *name）。
// 解析器明确不支持锚点/别名（issue #303）：碰到就 ok=false，回退行级启发式。
func isAnchorOrAlias(s string) bool {
	s = strings.TrimSpace(s)
	return strings.HasPrefix(s, "&") || strings.HasPrefix(s, "*")
}

// valueFor 解析 "key:" 之后的值：块标量 / 嵌套块 / flow / 纯标量。
func (p *parser) valueFor(keyIndent int, rest string) (*node, error) {
	rest = strings.TrimSpace(stripComment(rest))
	if rest == "" {
		save := p.i
		p.skipIgnorable()
		if p.i >= len(p.lines) {
			p.i = save
			return &node{kind: kindScalar}, nil
		}
		l := p.lines[p.i]
		// YAML 允许块序列与父键同缩进（issue #303 的现场写法）：
		//   roles:
		//   - name: engine
		// 此时 l.indent == keyIndent，但它是序列项，必须按子块解析；否则游标会停在
		// '- ' 行，parseMap 直接收工，后面的所有顶层键被静默丢弃。
		if l.indent > keyIndent || (l.indent == keyIndent && isSeqItem(l.body)) {
			child, err := p.parseBlock(l.indent)
			if err != nil {
				return nil, err
			}
			return child, nil
		}
		p.i = save
		return &node{kind: kindScalar}, nil
	}
	if isAnchorOrAlias(rest) {
		return nil, &parseError{"YAML 锚点/别名（&/*）不在支持子集内（issue #303）"}
	}
	switch rest[0] {
	case '|', '>':
		// 块标量：收集缩进 > keyIndent 的行（内容相对缩进保留；| 保留换行，> 折叠）。
		// 块标量里的任何 "key:" 字样都只是文本——这正是行级启发式会误判、解析器不会的场景。
		fold := rest[0] == '>'
		var body []string
		base := -1
		for p.i < len(p.lines) {
			l := p.lines[p.i]
			if l.isBlank {
				body = append(body, "")
				p.i++
				continue
			}
			if l.indent <= keyIndent {
				break
			}
			if base < 0 {
				base = l.indent
			}
			pad := l.indent - base
			if pad < 0 {
				pad = 0
			}
			body = append(body, strings.Repeat(" ", pad)+l.body)
			p.i++
		}
		for len(body) > 0 && body[len(body)-1] == "" {
			body = body[:len(body)-1]
		}
		sep := "\n"
		if fold {
			sep = " "
		}
		return &node{kind: kindScalar, scalar: strings.Join(body, sep)}, nil
	case '{':
		flow, err := p.collectFlow(rest, '{', '}')
		if err != nil {
			return nil, err
		}
		return parseFlowMap(flow)
	case '[':
		flow, err := p.collectFlow(rest, '[', ']')
		if err != nil {
			return nil, err
		}
		return parseFlowSeq(flow)
	}
	return &node{kind: kindScalar, scalar: unquote(strings.TrimSpace(rest))}, nil
}

// collectFlow 收集从首行开始、直到闭括号配平的 flow 文本（可跨行）。
func (p *parser) collectFlow(first string, open, close byte) (string, error) {
	buf := first
	depth := 0
	inS, inD := false, false
	count := func(s string) {
		for i := 0; i < len(s); i++ {
			switch s[i] {
			case '\'':
				if !inD {
					inS = !inS
				}
			case '"':
				if !inS {
					inD = !inD
				}
			case open:
				if !inS && !inD {
					depth++
				}
			case close:
				if !inS && !inD {
					depth--
				}
			}
		}
	}
	count(first)
	for depth > 0 && p.i < len(p.lines) {
		l := p.lines[p.i]
		p.i++
		trimmed := strings.TrimSpace(stripComment(l.raw))
		buf += " " + trimmed
		count(trimmed)
	}
	if depth != 0 {
		return "", &parseError{"flow 集合括号不配平"}
	}
	return buf, nil
}

// splitKey 把 "key: value" 拆成 key 与 value（"a:b" 无空格视作标量，URL 形态）。
func splitKey(s string) (key, val string, ok bool) {
	inS, inD := false, false
	depth := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '\'':
			if !inD {
				inS = !inS
			}
		case '"':
			if !inS {
				inD = !inD
			}
		case '{', '[':
			if !inS && !inD {
				depth++
			}
		case '}', ']':
			if !inS && !inD {
				depth--
			}
		case ':':
			if !inS && !inD && depth == 0 {
				if i+1 < len(s) && s[i+1] != ' ' {
					return "", "", false
				}
				return s[:i], strings.TrimSpace(s[i+1:]), true
			}
		}
	}
	return "", "", false
}

func unquote(s string) string {
	if len(s) >= 2 {
		if (s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'') {
			return s[1 : len(s)-1]
		}
	}
	return s
}

// ---- flow 集合（单段文本 → 节点）----

type flowParser struct {
	s []rune
	i int
}

func parseFlowMap(s string) (*node, error) {
	fp := &flowParser{s: []rune(strings.TrimSpace(s))}
	fp.trimBraces('{', '}')
	return fp.parseMap()
}

func parseFlowSeq(s string) (*node, error) {
	fp := &flowParser{s: []rune(strings.TrimSpace(s))}
	fp.trimBraces('[', ']')
	return fp.parseSeq()
}

func (fp *flowParser) trimBraces(open, close rune) {
	for len(fp.s) > 0 && (fp.s[0] == ' ' || fp.s[0] == open) {
		fp.s = fp.s[1:]
	}
	for len(fp.s) > 0 && (fp.s[len(fp.s)-1] == ' ' || fp.s[len(fp.s)-1] == close) {
		fp.s = fp.s[:len(fp.s)-1]
	}
}

func (fp *flowParser) skipSpace() {
	for fp.i < len(fp.s) && (fp.s[fp.i] == ' ' || fp.s[fp.i] == '\t') {
		fp.i++
	}
}

func (fp *flowParser) parseMap() (*node, error) {
	n := &node{kind: kindMap}
	for {
		fp.skipSpace()
		if fp.i >= len(fp.s) {
			return n, nil
		}
		if fp.s[fp.i] == ',' {
			fp.i++
			continue
		}
		key, err := fp.readScalar(":,")
		if err != nil {
			return nil, err
		}
		fp.skipSpace()
		var val *node
		if fp.i < len(fp.s) && fp.s[fp.i] == ':' {
			fp.i++
			fp.skipSpace()
			if fp.i < len(fp.s) && (fp.s[fp.i] == '{' || fp.s[fp.i] == '[') {
				open := fp.s[fp.i]
				sub, err := fp.collectFlow(open, matchingClose(open))
				if err != nil {
					return nil, err
				}
				if open == '{' {
					val, err = parseFlowMap(sub)
				} else {
					val, err = parseFlowSeq(sub)
				}
				if err != nil {
					return nil, err
				}
			} else {
				sv, err := fp.readScalar(",")
				if err != nil {
					return nil, err
				}
				sv = strings.TrimSpace(sv)
				if isAnchorOrAlias(sv) {
					return nil, &parseError{"YAML 锚点/别名（&/*）不在支持子集内（issue #303）"}
				}
				val = &node{kind: kindScalar, scalar: unquote(sv)}
			}
		} else {
			val = &node{kind: kindScalar}
		}
		n.keys = append(n.keys, unquote(strings.TrimSpace(key)))
		n.vals = append(n.vals, val)
	}
}

func (fp *flowParser) parseSeq() (*node, error) {
	n := &node{kind: kindSeq}
	for {
		fp.skipSpace()
		if fp.i >= len(fp.s) {
			return n, nil
		}
		if fp.s[fp.i] == ',' {
			fp.i++
			continue
		}
		s, err := fp.readScalar(",")
		if err != nil {
			return nil, err
		}
		s = strings.TrimSpace(s)
		if isAnchorOrAlias(s) {
			return nil, &parseError{"YAML 锚点/别名（&/*）不在支持子集内（issue #303）"}
		}
		if strings.HasPrefix(s, "{") {
			sub, err := parseFlowMap(s)
			if err != nil {
				return nil, err
			}
			n.items = append(n.items, sub)
			continue
		}
		n.items = append(n.items, &node{kind: kindScalar, scalar: unquote(s)})
	}
}

// readScalar 读到 stops 里的任一停止符（引号内的停止符不算）。
func (fp *flowParser) readScalar(stops string) (string, error) {
	start := fp.i
	inS, inD := false, false
	for fp.i < len(fp.s) {
		c := fp.s[fp.i]
		if c == '\'' && !inD {
			inS = !inS
		} else if c == '"' && !inS {
			inD = !inD
		} else if !inS && !inD && strings.ContainsRune(stops, c) {
			break
		}
		fp.i++
	}
	if inS || inD {
		return "", &parseError{"flow 标量引号不闭合"}
	}
	return string(fp.s[start:fp.i]), nil
}

func (fp *flowParser) collectFlow(open, close rune) (string, error) {
	start := fp.i
	depth := 0
	inS, inD := false, false
	for fp.i < len(fp.s) {
		c := fp.s[fp.i]
		if c == '\'' && !inD {
			inS = !inS
		} else if c == '"' && !inS {
			inD = !inD
		} else if !inS && !inD {
			if c == open {
				depth++
			} else if c == close {
				depth--
				if depth == 0 {
					fp.i++
					return string(fp.s[start:fp.i]), nil
				}
			}
		}
		fp.i++
	}
	return "", &parseError{"flow 集合未闭合"}
}

func matchingClose(open rune) rune {
	if open == '{' {
		return '}'
	}
	if open == '[' {
		return ']'
	}
	return open
}

// ---- 预检事实抽取 ----

type roleFacts struct {
	Name            string `json:"name"`
	HasPorts        bool   `json:"has_ports"`
	PodsPerInstance int    `json:"pods_per_instance"`
}

type facts struct {
	OK                     bool        `json:"ok"`
	Reason                 string      `json:"reason,omitempty"`
	ServicePresent         bool        `json:"service_present"`
	ServiceRole            string      `json:"service_role"`
	RolesPresent           bool        `json:"roles_present"`
	RoleCount              int         `json:"role_count"`
	AnyRolePorts           bool        `json:"any_role_ports"`
	MaxPodsPerInstance     int         `json:"max_pods_per_instance"`
	HasEngineLikeRole      bool        `json:"has_engine_like_role"`
	PodDefaultsAccelerator bool        `json:"pod_defaults_accelerator_declared"`
	AnyRoleAccelerator     bool        `json:"any_role_accelerator_declared"`
	Roles                  []roleFacts `json:"roles,omitempty"`
	// ModelPath 是从 roles[].files 脚本体解析出的模型路径（issue #310/#315B 的简易解析器，
	// 变量名无关：建赋值表 → 解析 serve 命令首参/行内变量引用 → 落到绝对路径）。
	// 空 = 没解析到（顶层 model_path 键由 run.sh 直读，优先级更高）。
	ModelPath string `json:"model_path,omitempty"`
}

// subtreeHasKey 递归检查子树里是否存在某个键（含自身）。
func subtreeHasKey(n *node, key string) bool {
	if n == nil {
		return false
	}
	if n.kind == kindMap {
		for i, k := range n.keys {
			if strings.Contains(k, key) || subtreeHasKey(n.vals[i], key) {
				return true
			}
		}
	}
	if n.kind == kindSeq {
		for _, item := range n.items {
			if subtreeHasKey(item, key) {
				return true
			}
		}
	}
	return false
}

func nodeHasNonEmptyListOrMap(n *node) bool {
	return n != nil && ((n.kind == kindSeq && len(n.items) > 0) || (n.kind == kindMap && len(n.keys) > 0))
}

func extractFacts(raw string) *facts {
	root, err := parseFirstDoc(raw)
	if err != nil {
		return &facts{OK: false, Reason: err.Error()}
	}
	f := &facts{OK: true, Roles: []roleFacts{}}

	if svc, ok := root.mapGet("service"); ok && svc != nil && svc.kind == kindMap {
		f.ServicePresent = true
		if role, ok := svc.mapGet("role"); ok {
			f.ServiceRole = strings.TrimSpace(role.scalarStr())
		}
	}

	if roles, ok := root.mapGet("roles"); ok && roles != nil && roles.kind == kindSeq {
		f.RolesPresent = true
		for _, item := range roles.items {
			if item == nil || item.kind != kindMap {
				continue
			}
			rf := roleFacts{}
			if name, ok := item.mapGet("name"); ok {
				rf.Name = name.scalarStr()
			}
			if ppi, ok := item.mapGet("podsPerInstance"); ok && ppi.kind == kindScalar {
				if n, err := strconv.Atoi(strings.TrimSpace(ppi.scalar)); err == nil {
					rf.PodsPerInstance = n
				}
			}
			if http, ok := item.mapGet("http"); ok {
				if ports, ok := http.mapGet("ports"); ok && nodeHasNonEmptyListOrMap(ports) {
					rf.HasPorts = true
				}
			}
			if ports, ok := item.mapGet("ports"); ok && nodeHasNonEmptyListOrMap(ports) {
				rf.HasPorts = true
			}
			if rf.PodsPerInstance > f.MaxPodsPerInstance {
				f.MaxPodsPerInstance = rf.PodsPerInstance
			}
			if rf.HasPorts {
				f.AnyRolePorts = true
			}
			if res, ok := item.mapGet("resources"); ok && subtreeHasKey(res, "huawei.com/Ascend910") {
				f.AnyRoleAccelerator = true
			}
			switch strings.ToLower(rf.Name) {
			case "engine", "prefill", "decode":
				f.HasEngineLikeRole = true
			}
			f.RoleCount++
			f.Roles = append(f.Roles, rf)
		}
	}

	if pd, ok := root.mapGet("podDefaults"); ok && pd != nil && pd.kind == kindMap {
		if res, ok := pd.mapGet("resources"); ok {
			// accelerator 可能声明在 resources 直接键上，也可能在 limits/requests 之下——递归找。
			f.PodDefaultsAccelerator = subtreeHasKey(res, "huawei.com/Ascend910")
		}
	}

	f.ModelPath = extractModelPath(root)
	return f
}

// ---- model_path 简易解析器（issue #315 的增强，变量名无关）-------------------------
//
// 现场的模型路径以 shell 形态藏在 roles[].files 的脚本体里。旧启发式只会认
// `MODEL_PATH=` 这个名字；这里做一个受限的 shell 解析器：
//   1. 收集赋值（可带 export 前缀）建变量表，值做 ${VAR}/$VAR 引用展开（两轮，够链式）；
//   2. 找 serve 命令行（vllm serve …，含 `\` 续行拼接），取首参/行内变量引用，
//      经变量表解析出**实际被加载的路径**——变量叫什么都行；
//   3. 兜底：赋值表里「恰好一个」形态像绝对路径的值（无空格、多级目录）→ 采用；
//      多个不同值时优先名字含 model/weight/ckpt 的，仍不唯一则宁缺勿错。
// 解析不了返回空串（run.sh 保持原启发式/挂载推断的降级链）。

// collectScripts 从树上收集所有像 shell 脚本的标量文本（files: 的值是常态；
// 兜底也收含 vllm serve 的长标量，防 files 以外的挂载形态）。
func collectScripts(n *node, out *[]string) {
	if n == nil {
		return
	}
	switch n.kind {
	case kindScalar:
		s := n.scalar
		if len(s) >= 40 && (strings.Contains(s, "\n") || strings.Contains(s, `\n`) || strings.Contains(s, "vllm serve")) {
			*out = append(*out, s)
		}
	case kindMap:
		for _, v := range n.vals {
			collectScripts(v, out)
		}
	case kindSeq:
		for _, item := range n.items {
			collectScripts(item, out)
		}
	}
}

// scriptLines 把脚本体折成逻辑行：字面量 \n（YAML 双引号标量）与真实换行都算行界，
// 以 `\` 结尾的行与下一行拼接（serve 命令的续行形态）。
func scriptLines(s string) []string {
	s = strings.ReplaceAll(s, `\n`, "\n")
	raw := strings.Split(s, "\n")
	var out []string
	for i := 0; i < len(raw); i++ {
		line := strings.TrimSpace(raw[i])
		for line != "" && strings.HasSuffix(line, `\`) && i+1 < len(raw) {
			line = strings.TrimSuffix(line, `\`) + " " + strings.TrimSpace(raw[i+1])
			i++
		}
		if line != "" {
			out = append(out, line)
		}
	}
	return out
}

// stripAssign 解析一行赋值：返回变量名与原始值；非赋值行返回 false。
func stripAssign(line string) (name, value string, ok bool) {
	s := strings.TrimSpace(line)
	s = strings.TrimPrefix(s, "export ")
	if s == "" || !isIdentByte(s[0]) {
		return "", "", false
	}
	eq := strings.IndexByte(s, '=')
	if eq <= 0 {
		return "", "", false
	}
	name = s[:eq]
	for i := 0; i < len(name); i++ {
		c := name[i]
		if !isIdentByte(c) && !(i > 0 && (c >= '0' && c <= '9')) {
			return "", "", false
		}
	}
	value = strings.TrimSpace(s[eq+1:])
	return name, value, true
}

func isIdentByte(c byte) bool {
	return c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

// cleanValue 剥引号与行内注释（# 前须有空白，避免误伤路径里的 #——路径里不该有，
// 但保守处理：只在未加引号的值上剥注释）。
func cleanValue(v string) string {
	if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
		inner := v[1 : len(v)-1]
		if v[0] == '"' {
			inner = strings.ReplaceAll(inner, `\"`, `"`)
		}
		return inner
	}
	if i := strings.Index(v, " #"); i >= 0 {
		v = v[:i]
	}
	return strings.TrimSpace(v)
}

// expandRefs 把 s 里的 ${VAR}/$VAR 用表值展开（两轮足够现场出现的链式赋值）；
// 未定义的引用原样保留（解析不出来就别瞎猜）。
func expandRefs(s string, vars map[string]string) string {
	for pass := 0; pass < 2; pass++ {
		var b strings.Builder
		for i := 0; i < len(s); i++ {
			if s[i] != '$' {
				b.WriteByte(s[i])
				continue
			}
			if i+1 < len(s) && s[i+1] == '{' {
				end := strings.IndexByte(s[i+2:], '}')
				if end >= 0 {
					name := s[i+2 : i+2+end]
					if v, ok := vars[name]; ok {
						b.WriteString(v)
					} else {
						b.WriteString(s[i : i+end+3])
					}
					i += end + 2
					continue
				}
			}
			j := i + 1
			for j < len(s) && (isIdentByte(s[j]) || (s[j] >= '0' && s[j] <= '9')) {
				j++
			}
			if j > i+1 {
				if v, ok := vars[s[i+1:j]]; ok {
					b.WriteString(v)
				} else {
					b.WriteString(s[i:j])
				}
				i = j - 1
				continue
			}
			b.WriteByte('$')
		}
		s = b.String()
	}
	return s
}

// looksLikePath 判断一个（已展开的）值是否形态像模型路径：绝对路径、无空白、多级。
func looksLikePath(v string) bool {
	if len(v) == 0 || v[0] != '/' || strings.ContainsAny(v, " \t\n") {
		return false
	}
	return strings.Count(v, "/") >= 2
}

// extractModelPath 从 values 树里解析模型路径；解析不了返回空。
func extractModelPath(root *node) string {
	var scripts []string
	collectScripts(root, &scripts)

	for _, script := range scripts {
		lines := scriptLines(script)

		// 1. 赋值表（原始值 + 展开值两份：展开值供路径判定，原始值供引用展开）。
		vars := map[string]string{} // 名 → 展开后
		raws := map[string]string{} // 名 → 清洗后未展开（展开时防自引用死循环）
		order := []string{}         // 声明序（兜底多候选时按序取）
		var serveLine string
		for _, ln := range lines {
			if serveLine == "" && (strings.Contains(ln, "vllm serve") || strings.Contains(ln, "sglang serve")) {
				serveLine = ln
			}
			name, value, ok := stripAssign(ln)
			if !ok {
				continue
			}
			cleaned := cleanValue(value)
			if _, dup := raws[name]; !dup {
				order = append(order, name)
			}
			raws[name] = cleaned
		}
		for _, name := range order {
			vars[name] = expandRefs(raws[name], raws)
		}

		// 2. serve 命令行：首参或行内任意变量引用，展开后形态像路径 → 采用。
		if serveLine != "" {
			// 首参（serve 后第一个 token）。
			if i := strings.Index(serveLine, "serve"); i >= 0 {
				rest := strings.TrimSpace(serveLine[i+len("serve"):])
				if tok := firstToken(rest); tok != "" {
					if v := resolveToken(tok, vars); looksLikePath(v) {
						return v
					}
				}
			}
			// 行内其余 $VAR 引用（--model $W、--tokenizer $T 之类）。
			for _, name := range varNamesIn(serveLine) {
				if v, ok := vars[name]; ok && looksLikePath(v) {
					return v
				}
			}
		}

		// 3. 兜底：赋值表里形态像路径的值。唯一 → 采用；多个 → 名字含
		//    model/weight/ckpt 的优先，仍不唯一则宁缺勿错。
		var candidates []string
		for _, name := range order {
			if looksLikePath(vars[name]) {
				candidates = append(candidates, vars[name])
			}
		}
		distinct := map[string]bool{}
		var uniq []string
		for _, c := range candidates {
			if !distinct[c] {
				distinct[c] = true
				uniq = append(uniq, c)
			}
		}
		if len(uniq) == 1 {
			return uniq[0]
		}
		if len(uniq) > 1 {
			for _, c := range uniq {
				for _, name := range order {
					if vars[name] == c && nameHintMatches(name) {
						return c
					}
				}
			}
		}
	}
	return ""
}

func nameHintMatches(name string) bool {
	ln := strings.ToLower(name)
	return strings.Contains(ln, "model") || strings.Contains(ln, "weight") ||
		strings.Contains(ln, "ckpt") || strings.Contains(ln, "checkpoint")
}

func firstToken(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexAny(s, " \t"); i >= 0 {
		return strings.TrimSpace(s[:i])
	}
	return s
}

// resolveToken 解析 serve 首参：剥引号；$VAR/${VAR} 查表；字面量原样。
func resolveToken(tok string, vars map[string]string) string {
	tok = strings.Trim(tok, `"'`)
	if strings.HasPrefix(tok, "$") {
		name := strings.TrimPrefix(strings.TrimPrefix(tok, "$"), "{")
		name = strings.TrimSuffix(name, "}")
		return vars[name]
	}
	return tok
}

// varNamesIn 收集一行里的所有 $VAR/${VAR} 名（去重，按出现序）。
func varNamesIn(line string) []string {
	var out []string
	seen := map[string]bool{}
	for i := 0; i < len(line); i++ {
		if line[i] != '$' {
			continue
		}
		var name string
		if i+1 < len(line) && line[i+1] == '{' {
			end := strings.IndexByte(line[i+2:], '}')
			if end < 0 {
				continue
			}
			name = line[i+2 : i+2+end]
			i += end + 2
		} else {
			j := i + 1
			for j < len(line) && (isIdentByte(line[j]) || (line[j] >= '0' && line[j] <= '9')) {
				j++
			}
			if j == i+1 {
				continue
			}
			name = line[i+1 : j]
			i = j - 1
		}
		if !seen[name] {
			seen[name] = true
			out = append(out, name)
		}
	}
	return out
}

// ---- 入口 ----

func run() int {
	args := os.Args[1:]
	if len(args) >= 1 && args[0] == "--self-test" {
		if err := selfTest(); err != nil {
			fmt.Fprintln(os.Stderr, "self-test FAIL:", err)
			return 1
		}
		fmt.Println("self-test OK")
		return 0
	}
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "用法: values-check <values.yaml> | --self-test")
		return 2
	}
	raw, err := os.ReadFile(args[0])
	if err != nil {
		fmt.Fprintln(os.Stderr, "read:", err)
		return 2
	}
	out, err := json.Marshal(extractFacts(string(raw)))
	if err != nil {
		fmt.Fprintln(os.Stderr, "encode:", err)
		return 2
	}
	fmt.Println(string(out))
	return 0
}

func main() { os.Exit(run()) }
