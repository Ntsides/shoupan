// 守盘前端：原生 JS，事件委托 + 整块渲染；所有动态文本经 escapeHtml 转义。
const state = {
  view: "audit", scan: null, scanError: "", loading: false,
  filter: "all", query: "", expanded: {},
  snapshots: [], snapProject: "", snapDiff: null, busy: "",
  cloneDiff: null,
  profiles: [], profileId: "mock-fast", protocol: "responses", probing: false, probeResults: [], history: [], probeError: "", editing: null,
  margin: { minMargin: 10, buffer: 2, rows: [
    { name: "标准组-0.075", customer: 0.075, upstream: 0.055 },
    { name: "主力组-0.085", customer: 0.085, upstream: 0.075 },
    { name: "高速组-0.11", customer: 0.11, upstream: 0.09 },
  ] },
  ports: null, portFilter: "dev", portsError: "", portsLoading: false,
  modal: null, notice: "",
};

const $ = (s) => document.querySelector(s);
function escapeHtml(v) { return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
const esc = escapeHtml;
function fmtBytes(n) {
  if (!Number.isFinite(n)) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}
function fmtTime(ms) {
  if (!Number.isFinite(ms) || !ms) return "—";
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  if (min < 1440) return `${Math.round(min / 60)} 小时前`;
  if (min < 43200) return `${Math.round(min / 1440)} 天前`;
  return new Date(ms).toLocaleDateString("zh-CN");
}
function fmtMs(v) { return Number.isFinite(v) ? (v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`) : "—"; }
const median = (arr) => { const a = arr.filter(Number.isFinite).sort((x, y) => x - y); if (!a.length) return null; const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

async function api(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: opts.method && opts.method !== "GET" ? { "Content-Type": "application/json" } : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const q = (obj) => Object.entries(obj).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");

function notify(text) {
  state.notice = text; render();
  setTimeout(() => { if (state.notice === text) { state.notice = ""; render(); } }, 3500);
}
function copyText(text) {
  if (typeof navigator !== "undefined" && navigator.clipboard) return navigator.clipboard.writeText(text).then(() => true, () => false);
  return Promise.resolve(false);
}
const projectById = (id) => (state.scan ? state.scan.projects.find((p) => p.id === id) : null);

// ---------- 纯函数 ----------
function evaluateMarginRow(customerRate, upstreamRate, minMarginPct, bufferPct) {
  const r = (x) => Math.round(x * 1e8) / 1e8; // 消掉二进制浮点尾数
  const num = (v) => (v === "" || v === null ? NaN : Number(v));
  const c = num(customerRate), u = num(upstreamRate), m = num(minMarginPct), b = num(bufferPct);
  if (![c, u, m, b].every(Number.isFinite) || c <= 0 || u < 0) return { status: "invalid", ceiling: null, headroom: null, actualMarginPct: null };
  const ceiling = r(c * (1 - (m + b) / 100)), headroom = r(ceiling - u), actualMarginPct = r(((c - u) / c) * 100);
  return { status: u > c ? "loss" : u > ceiling ? "blocked" : "ok", ceiling, headroom, actualMarginPct };
}

function buildHandoffMarkdown(p) {
  const L = [`# 项目交接底单：${p.name}`, "", `> 守盘生成于 ${new Date().toLocaleString("zh-CN")}。新 AI 会话动手前先读这一页。`, "", "## 位置", `- 路径：\`${p.path}\``];
  if (p.kind === "plain") {
    L.push(`- 没有 Git 版本管理：${p.fileCount} 个文件，最近修改 ${fmtTime(p.latestMtime)}。改动前先在守盘里拍护栏快照。`);
  } else {
    L.push(`- Git：分支 \`${p.branch}\` @ \`${p.head}\`${p.upstream ? `，跟踪 \`${p.upstream}\` ${p.track || "（已同步）"}` : "，没有跟踪远端"}`);
    L.push(`- 远端：${p.remotes.length ? p.remotes.map((r) => `\`${r}\``).join("、") : "无（代码只在本机）"}`);
    if (p.newerWorktrees.length) {
      L.push("", "## ⚠️ 有比当前目录更新的工作树");
      for (const w of p.newerWorktrees) L.push(`- \`${w.path}\`（${w.branch ? `分支 ${w.branch}` : `HEAD ${w.head}`}，最新提交 ${fmtTime(w.lastCommit && w.lastCommit.time)}「${(w.lastCommit && w.lastCommit.subject) || ""}」）`);
      L.push("- 继续开发前先和用户确认在哪个目录工作，别在旧目录上重复劳动。");
    }
    const tmp = p.worktrees.filter((w) => w.inTmp && w.exists);
    if (tmp.length) { L.push("", "## ⚠️ /tmp 下的工作树（重启可能被清空）"); tmp.forEach((w) => L.push(`- \`${w.path}\`（${w.branch || w.head}，${w.changes} 处未提交）`)); }
    L.push("", `## 未提交改动（${p.modifiedCount} 处修改 · ${p.untrackedCount} 个新文件）`);
    p.modified.slice(0, 50).forEach((m) => L.push(`- \`${m.xy}\` ${m.file}`));
    p.untracked.slice(0, 50).forEach((f) => L.push(`- \`??\` ${f}`));
    const more = p.modifiedCount + p.untrackedCount - Math.min(50, p.modified.length) - Math.min(50, p.untracked.length);
    if (more > 0) L.push(`- ……其余 ${more} 个见 git status`);
    if (!p.modifiedCount && !p.untrackedCount) L.push("- 无");
    for (const b of p.bulkDeletions) L.push(`- 已折叠批量删除：\`${b.prefix}\` 下 ${b.count} 项（多为清理旧目录，提交或恢复前先问用户）`);
    if (p.unpushedBranches.length) { L.push("", "## 未推送的本地分支"); p.unpushedBranches.forEach((b) => L.push(`- \`${b.name}\` ${b.upstream ? b.track : "（无远端）"}「${b.subject}」`)); }
    if (p.treasures.length) { L.push("", "## 被 .gitignore 忽略但重要的文件（git push 带不走）"); p.treasures.forEach((t) => L.push(`- \`${t.file}\`（${fmtBytes(t.size)}，${fmtTime(t.mtime)}）`)); }
  }
  if (p.secrets && p.secrets.length) { L.push("", "## 本地敏感配置（只列文件名，禁止读取或外传内容）"); p.secrets.forEach((s) => L.push(`- \`${s}\``)); }
  L.push("", "## 操作红线", "- 删除、移动、重命名、整体覆盖，以及 git reset / checkout -- / clean / push --force 之前，必须先向用户确认。", "- 清理目录前，先备份上面列出的未提交、未推送和被忽略的重要文件。");
  return L.join("\n");
}

// ---------- 渲染 ----------
const RISK = { danger: "高危", warn: "注意", clean: "安全" };
function render() {
  const views = { audit: renderAudit, diff: renderDiff, stream: renderStream, ports: renderPorts };
  $("#app").innerHTML = (views[state.view] || renderAudit)() + renderModal() + (state.notice ? `<div class="notice" role="status">${esc(state.notice)}</div>` : "");
  document.querySelectorAll("[data-nav]").forEach((b) => b.classList.toggle("is-active", b.dataset.nav === state.view));
}

function pageHead(title, sub, actions = "") { return `<header class="page-head"><div><h1>${esc(title)}</h1><p class="muted small">${sub}</p></div><div class="actions">${actions}</div></header>`; }
const metric = (label, value, hint, tone) => `<div class="metric ${value ? tone : "zero"}"><span class="muted small">${esc(label)}</span><strong>${esc(value)}</strong><span class="muted small">${esc(hint)}</span></div>`;

function renderAudit() {
  const scan = state.scan;
  const sub = scan ? `${esc(scan.workspaceRoot)} · ${scan.summary.projectCount} 个项目 · ${fmtTime(scan.scannedAt)}巡检，用时 ${fmtMs(scan.durationMs)}` : "巡检工作区里每个项目的真实状态";
  const head = pageHead("防丢巡检", sub, `<button class="btn" type="button" data-action="refresh" ${state.loading ? "disabled" : ""}>${state.loading ? "巡检中…" : "重新巡检"}</button>`);
  if (state.scanError) return head + `<div class="empty error">巡检失败：${esc(state.scanError)}</div>`;
  if (!scan) return head + `<div class="empty">正在巡检工作区…</div>`;
  const s = scan.summary;
  const filters = [["all", "全部"], ["danger", "仅看高危"], ["worktree", "含工作树分身"], ["plain", "无 Git 项目"]];
  return head + `
    <section class="metrics">
      ${metric("高危防丢项目", s.dangerCount, "未提交 / 未推送 / 工作树分叉", "danger")}
      ${metric(".gitignore 隐形文档", s.treasureCount, "git push 带不走的文档", "danger")}
      ${metric("工作树预警", s.worktreeAlerts, "更新的、/tmp 下的、失效的", "warn")}
      ${metric("残骸与散落备份", s.anomalyCount, "命令残骸、zip 备份包", "warn")}
    </section>
    ${renderAlerts()}
    <section class="toolbar" aria-label="筛选">
      ${filters.map(([k, label]) => `<button type="button" class="btn chip ${state.filter === k ? "is-active" : ""}" data-action="filter" data-filter="${k}">${label}</button>`).join("")}
      <input type="search" placeholder="按项目名或路径搜索" aria-label="搜索项目" data-bind="query" value="${esc(state.query)}" />
    </section>
    <div id="project-list">${renderProjectList()}</div>`;
}

function renderAlerts() {
  const items = state.scan.anomalies.map((a) => `<li><code>${esc(a.rel)}</code> · ${a.type === "archive-backup" ? fmtBytes(a.size) + " · " : ""}${esc(a.reason)}</li>`);
  const tmp = state.scan.projects.flatMap((p) => p.worktrees.filter((w) => w.inTmp && w.exists).map((w) => `<li><code>${esc(w.path)}</code> · 属于 ${esc(p.rel)}，在 /tmp 下，重启 Mac 可能被清空（${esc(w.changes)} 处未提交）</li>`));
  let html = "";
  if (tmp.length) html += `<details class="alert bad" open><summary>${tmp.length} 个工作树放在临时目录</summary><ul>${tmp.join("")}</ul></details>`;
  if (items.length) html += `<details class="alert"><summary>${items.length} 个目录残骸 / 散落备份</summary><ul>${items.join("")}</ul><p class="muted small">守盘只提示，不会删除。确认无用后请自己处理。</p></details>`;
  return html;
}

function filteredProjects() {
  const kw = state.query.trim().toLowerCase();
  return state.scan.projects.filter((p) => {
    if (state.filter === "danger" && p.riskLevel !== "danger") return false;
    if (state.filter === "worktree" && !p.worktrees.some((w) => !w.isSelf)) return false;
    if (state.filter === "plain" && p.kind !== "plain") return false;
    return !kw || p.rel.toLowerCase().includes(kw);
  });
}

function renderProjectList() {
  if (!state.scan) return "";
  const list = filteredProjects();
  return list.length ? list.map(projectCard).join("") : `<div class="empty">没有符合条件的项目</div>`;
}

function projectCard(p) {
  const id = esc(p.id);
  const meta = p.kind === "plain"
    ? `无 Git · ${esc(p.fileCount)} 个文件${p.truncated ? "+" : ""} · 最近修改 ${fmtTime(p.latestMtime)}`
    : `分支 <code>${esc(p.branch)}</code> @ <code>${esc(p.head)}</code> · ${p.remotes.length ? `远端 ${esc(p.remotes[0].split(" ")[0])}` : "无远端"}${p.track ? ` · ${esc(p.track)}` : ""} · 最近提交 ${fmtTime(p.lastCommit && p.lastCommit.time)}`;
  return `<article class="card risk-${esc(p.riskLevel)}">
    <header><span class="badge ${esc(p.riskLevel)}">${RISK[p.riskLevel] || ""}</span><h3>${esc(p.rel)}</h3>${p.kind === "worktree" ? `<span class="badge info">独立工作树</span>` : ""}</header>
    <p class="meta">${meta}</p>
    ${p.riskReasons.length ? `<ul class="reasons">${p.riskReasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : `<p class="meta">全部已提交并推送，没有盲区。</p>`}
    <div class="actions">
      <button type="button" class="btn" data-action="toggle" data-id="${id}">${state.expanded[p.id] ? "收起明细" : "查看真相明细"}</button>
      <button type="button" class="btn primary" data-action="handoff" data-id="${id}">复制 AI 交接底单</button>
      <button type="button" class="btn" data-action="snap-project" data-id="${id}">拍护栏快照</button>
    </div>
    ${state.expanded[p.id] ? renderProjectDetail(p) : ""}
  </article>`;
}

function fileButton(p, file, label) { return `<button type="button" class="linkish" data-action="git-file" data-id="${esc(p.id)}" data-file="${esc(file)}">${esc(label || file)}</button>`; }

function renderProjectDetail(p) {
  if (p.kind === "plain") {
    return `<div class="detail"><p class="muted">这个目录没有 Git。改动前点「拍护栏快照」，随时可以对比 AI 改了什么。</p>${p.secrets.length ? `<h3>敏感配置（只列文件名）</h3><ul class="filelist">${p.secrets.map((s) => `<li><code>${esc(s)}</code></li>`).join("")}</ul>` : ""}</div>`;
  }
  const changes = [...p.modified.map((m) => `<li><span class="xy">${esc(m.xy)}</span>${fileButton(p, m.file)}</li>`), ...p.untracked.map((f) => `<li><span class="xy">??</span>${fileButton(p, f)}</li>`)];
  const hidden = p.modifiedCount + p.untrackedCount - p.modified.length - p.untracked.length;
  const wts = p.worktrees.filter((w) => !w.isSelf);
  return `<div class="detail">
    <h3>未提交改动（点文件看差异）</h3>
    ${changes.length ? `<ul class="filelist">${changes.join("")}</ul>${hidden > 0 ? `<p class="muted small">另有 ${hidden} 个未列出</p>` : ""}` : `<p class="muted">无</p>`}
    ${p.bulkDeletions.map((b) => `<p class="muted small">已折叠 <code>${esc(b.prefix)}</code> 下 ${esc(b.count)} 项批量删除噪音</p>`).join("")}
    ${p.treasures.length ? `<h3>被 .gitignore 忽略的重要文档（git push 带不走）</h3><ul class="filelist">${p.treasures.map((t) => `<li>${fileButton(p, t.file)}<span class="muted small">${fmtBytes(t.size)} · ${fmtTime(t.mtime)}</span></li>`).join("")}</ul>` : ""}
    ${p.secrets.length ? `<h3>被忽略的敏感配置（只列文件名）</h3><ul class="filelist">${p.secrets.map((s) => `<li><code>${esc(s)}</code></li>`).join("")}</ul>` : ""}
    ${wts.length ? `<h3>工作树家族</h3><table><thead><tr><th>路径</th><th>分支</th><th>最新提交</th><th>未提交</th><th>状态</th></tr></thead><tbody>${wts.map((w) => `<tr>
      <td class="mono">${esc(w.path)}</td><td>${esc(w.branch || w.head)}</td>
      <td>${w.lastCommit ? `${fmtTime(w.lastCommit.time)}<br><span class="muted small">${esc(w.lastCommit.subject)}</span>` : "—"}</td>
      <td>${w.exists ? esc(w.changes) : "—"}</td>
      <td>${[p.newerWorktrees.some((n) => n.path === w.path) ? `<span class="badge danger">比当前新</span>` : "", w.inTmp && w.exists ? `<span class="badge danger">在 /tmp</span>` : "", w.prunable ? `<span class="badge warn">目录已失效</span>` : "", w.hidden ? `<span class="badge info">Finder 隐藏</span>` : "", w.isMain ? `<span class="badge info">主仓库</span>` : ""].join(" ")}</td></tr>`).join("")}</tbody></table>` : ""}
    ${p.unpushedBranches.length ? `<h3>未推送的本地分支</h3><table><thead><tr><th>分支</th><th>远端</th><th>最后提交</th></tr></thead><tbody>${p.unpushedBranches.map((b) => `<tr><td><code>${esc(b.name)}</code></td><td>${b.upstream ? esc(`${b.upstream} ${b.track}`) : "无远端"}</td><td>${fmtTime(b.time)} · ${esc(b.subject)}</td></tr>`).join("")}</tbody></table>` : ""}
    ${p.ignoredBuildCount ? `<p class="muted small">另有 ${esc(p.ignoredBuildCount)} 项被忽略的依赖 / 构建产物，可重新生成，未列出。</p>` : ""}
  </div>`;
}

function renderDiffLines(lines) {
  const sign = { add: "+", del: "-", ctx: " ", meta: "" };
  return `<div class="diff">${lines.map((l) => `<div class="dl ${esc(l.type)}"><span class="ln">${esc(l.lineA ?? "")}</span><span class="ln">${esc(l.lineB ?? "")}</span><code>${esc((sign[l.type] ?? "") + (l.text ?? ""))}</code></div>`).join("")}</div>`;
}

function renderModal() {
  const m = state.modal;
  if (!m) return "";
  const body = m.lines ? renderDiffLines(m.lines) : `<textarea id="modal-text" readonly aria-label="${esc(m.title)}">${esc(m.text)}</textarea>`;
  return `<div class="modal-back" data-action="close-modal"><div class="modal" role="dialog" aria-modal="true" aria-label="${esc(m.title)}" data-stop="1">
    <header><h2>${esc(m.title)}</h2><div class="actions">${m.text !== undefined ? `<button type="button" class="btn primary" data-action="copy-modal">复制</button>` : ""}<button type="button" class="btn" data-action="close-modal">关闭（Esc）</button></div></header>
    ${m.hint ? `<p class="muted small">${esc(m.hint)}</p>` : ""}${body}</div></div>`;
}

function projectOptions(selected) {
  if (!state.scan) return `<option value="">（巡检完成后可选）</option>`;
  const opts = [];
  for (const p of state.scan.projects) {
    opts.push(`<option value="${esc(p.path)}" ${p.path === selected ? "selected" : ""}>${esc(p.rel)}</option>`);
    for (const w of p.worktrees) if (!w.isSelf && w.exists) opts.push(`<option value="${esc(w.path)}" ${w.path === selected ? "selected" : ""}>  └ 工作树 ${esc(w.path)}</option>`);
  }
  return opts.join("");
}

function renderDiff() {
  const head = pageHead("分身与快照", "别再手动复制 -backup 文件夹：AI 动手前拍快照，动完一眼看清改了什么");
  const snaps = state.snapshots;
  const groups = state.scan ? state.scan.cloneGroups : [];
  return head + `
  <section class="panel">
    <h2>一键护栏快照</h2>
    <p class="muted small">去重压缩存到 ~/.config/shoupan，包含被 .gitignore 忽略的文档，自动跳过 .env 等敏感文件和 node_modules。不会改动项目本身。</p>
    <div class="row">
      <select id="snap-project" aria-label="选择项目">${projectOptions(state.snapProject)}</select>
      <input id="snap-note" type="text" maxlength="200" placeholder="一句话备注，如：让 AI 重构网关前" aria-label="快照备注" />
      <button type="button" class="btn primary" data-action="create-snapshot" ${state.busy ? "disabled" : ""}>${state.busy === "snap" ? "拍摄中…" : "拍快照"}</button>
    </div>
    ${snaps.length ? `<table><thead><tr><th>时间</th><th>项目</th><th>备注</th><th>文件</th><th>体积</th><th></th></tr></thead><tbody>${snaps.map((s) => `<tr>
      <td>${fmtTime(s.createdAt)}</td><td>${esc(s.projectName)}</td><td>${esc(s.note) || `<span class="muted">—</span>`}</td><td>${esc(s.fileCount)}${s.truncated ? "+" : ""}</td><td>${fmtBytes(s.totalBytes)}</td>
      <td class="actions"><button type="button" class="btn" data-action="snap-diff" data-id="${esc(s.id)}">与当前对比</button><button type="button" class="btn danger" data-action="snap-delete" data-id="${esc(s.id)}">删除</button></td></tr>`).join("")}</tbody></table>` : `<p class="muted">还没有快照。</p>`}
    ${state.snapDiff ? renderSnapDiff() : ""}
  </section>
  <section class="panel">
    <h2>同源分身 / 备份对比</h2>
    <p class="muted small">自动发现工作树家族、-backup / -1 备份、结构相同的拷贝。点「对比」看两边差在哪几个文件。</p>
    ${groups.length ? groups.map((g) => `<div class="group"><strong>${esc(g.label)}</strong><ul>${g.members.map((m, i) => `<li><code>${esc(m.name)}</code>${m.note ? ` <span class="muted small">${esc(m.note)}</span>` : ""}${i ? ` <button type="button" class="btn" data-action="compare" data-a="${esc(g.members[0].path)}" data-b="${esc(m.path)}">与 ${esc(g.members[0].name)} 对比</button>` : ""}</li>`).join("")}</ul></div>`).join("") : `<p class="muted">没有发现分身。</p>`}
    <h3>手动任选两个目录</h3>
    <div class="row"><select id="cmp-a" aria-label="目录 A">${projectOptions("")}</select><span>↔</span><select id="cmp-b" aria-label="目录 B">${projectOptions("")}</select><button type="button" class="btn" data-action="manual-compare">对比</button></div>
    ${state.busy === "compare" ? `<p class="muted">对比中…</p>` : state.cloneDiff ? renderCloneDiff() : ""}
  </section>`;
}

function fileList(items, action, extra) {
  if (!items.length) return `<p class="muted small">无</p>`;
  const shown = items.slice(0, 300);
  return `<ul class="filelist">${shown.map((f) => `<li><button type="button" class="linkish" data-action="${action}" data-file="${esc(f)}" ${extra}>${esc(f)}</button></li>`).join("")}</ul>${items.length > 300 ? `<p class="muted small">只显示前 300 个，共 ${items.length} 个</p>` : ""}`;
}

function renderSnapDiff() {
  const d = state.snapDiff, id = `data-id="${esc(d.snapshot.id)}"`;
  return `<h3>快照「${esc(d.snapshot.note || d.snapshot.projectName)}」之后的变化：${d.modified.length} 修改 · ${d.added.length} 新增 · ${d.removed.length} 删除 · ${esc(d.unchanged)} 未变</h3>
    <div class="grid2"><div><strong>修改</strong>${fileList(d.modified, "snap-file", id)}</div><div><strong>新增</strong>${fileList(d.added, "snap-file", id)}</div><div><strong>删除（可看快照原文）</strong>${fileList(d.removed, "snap-raw", id)}</div></div>`;
}

function renderCloneDiff() {
  const d = state.cloneDiff, rel = (list) => list.map((x) => x.relPath);
  return `<h3>${esc(d.identicalCount)} 个相同 · ${d.modified.length} 个不同 · 仅 A 有 ${d.onlyInA.length} · 仅 B 有 ${d.onlyInB.length}${d.truncated ? "（文件太多，只比较了前 4000 个）" : ""}</h3>
    <p class="muted small">A：<code>${esc(d.dirA)}</code><br>B：<code>${esc(d.dirB)}</code></p>
    <div class="grid2"><div><strong>内容不同</strong>${fileList(rel(d.modified), "clone-file", "")}</div><div><strong>仅 A 有</strong>${fileList(rel(d.onlyInA), "clone-file", "")}</div><div><strong>仅 B 有</strong>${fileList(rel(d.onlyInB), "clone-file", "")}</div></div>`;
}

function marginCell(row) {
  const m = evaluateMarginRow(row.customer, row.upstream, state.margin.minMargin, state.margin.buffer);
  if (m.status === "invalid") return `<span class="status-invalid">请填写有效倍率</span>`;
  const label = { ok: "✓ 安全放行", loss: "❌ 倒挂亏损", blocked: `⚠️ 触发利润控制拒选（超上限 ${Math.abs(m.headroom).toFixed(4)}，开启后该组选不到账号）` }[m.status];
  return `上限 <b>${m.ceiling.toFixed(4)}</b> · 余量 <b>${m.headroom.toFixed(4)}</b> · 毛利 <b>${m.actualMarginPct.toFixed(2)}%</b><br><span class="status-${m.status}">${label}</span>`;
}
function updateMargin() { state.margin.rows.forEach((row, i) => { $(`#mres-${i}`).innerHTML = marginCell(row); }); }

function renderStream() {
  const head = pageHead("流式听诊", "Responses / Chat Completions 双协议：响应头 → 首帧 → 推理 → 首字 → 完成，五段耗时一眼看出慢在哪");
  const profiles = state.profiles.length ? state.profiles : [{ id: "mock-fast", name: "内置仿真 · 极速健康流", builtin: true }];
  const custom = state.profiles.filter((p) => !p.builtin);
  const ed = state.editing ? custom.find((p) => p.id === state.editing) || {} : {};
  return head + `
  <section class="panel">
    <h2>五段 SSE 听诊</h2>
    <div class="row">
      <select id="probe-profile" aria-label="上游档案">${profiles.map((p) => `<option value="${esc(p.id)}" ${p.id === state.profileId ? "selected" : ""}>${esc(p.name)}${p.builtin ? "" : ` · ${esc(p.model)}`}</option>`).join("")}</select>
      <select id="probe-protocol" aria-label="协议">${[["responses", "POST /v1/responses"], ["chat", "POST /v1/chat/completions"], ["both", "双协议同台对比"]].map(([v, l]) => `<option value="${v}" ${v === state.protocol ? "selected" : ""}>${l}</option>`).join("")}</select>
      <button type="button" class="btn primary" data-action="run-probe" ${state.probing ? "disabled" : ""}>${state.probing ? "听诊中…" : "开始听诊"}</button>
    </div>
    <p class="muted small">真实上游会消耗少量 token（默认最多 64 个输出）。内置仿真免 Key，可先看三种典型故障长什么样。</p>
    ${state.probeError ? `<div class="alert bad">${esc(state.probeError)}</div>` : ""}
    ${state.probeResults.map(renderProbeResult).join("")}
    ${renderHistory()}
    <details ${state.editing ? "open" : ""}><summary>${state.editing ? "编辑上游档案" : "添加真实上游档案"}</summary>
      <div class="row">
        <input id="pf-name" type="text" maxlength="60" placeholder="名称，如 主力线路-0.085" value="${esc(ed.name)}" aria-label="名称" />
        <input id="pf-base" type="text" maxlength="200" placeholder="接口地址，如 https://api.example.com/v1" value="${esc(ed.baseUrl)}" aria-label="接口地址" />
        <input id="pf-model" type="text" maxlength="100" placeholder="模型名" value="${esc(ed.model)}" aria-label="模型名" />
        <input id="pf-key" type="password" maxlength="500" autocomplete="off" placeholder="${ed.hasKey ? `已保存 ${esc(ed.maskedKey)}，留空不改` : "API Key（只存本机 0600 文件）"}" aria-label="API Key" />
        <button type="button" class="btn primary" data-action="save-profile">保存</button>
        ${state.editing ? `<button type="button" class="btn" data-action="cancel-edit">取消</button>` : ""}
      </div>
      ${custom.length ? `<table><tbody>${custom.map((p) => `<tr><td>${esc(p.name)}</td><td class="mono">${esc(p.baseUrl)}</td><td>${esc(p.model)}</td><td>${p.hasKey ? esc(p.maskedKey) : "无 Key"}</td><td class="actions"><button type="button" class="btn" data-action="edit-profile" data-id="${esc(p.id)}">编辑</button><button type="button" class="btn danger" data-action="delete-profile" data-id="${esc(p.id)}">删除</button></td></tr>`).join("")}</tbody></table>` : ""}
    </details>
  </section>
  <section class="panel">
    <h2>分组倍率 · 利润控制红线验算</h2>
    <p class="muted small">允许的上游倍率上限 = 客户倍率 ×（1 − 最低毛利率 − 安全缓冲）。上游倍率超过上限时，开启利润控制会导致该组选不到账号。</p>
    <div class="row">
      <label>最低毛利率 % <input type="number" step="0.5" value="${esc(state.margin.minMargin)}" data-margin="minMargin" style="width:80px" /></label>
      <label>安全缓冲 % <input type="number" step="0.5" value="${esc(state.margin.buffer)}" data-margin="buffer" style="width:80px" /></label>
      <button type="button" class="btn" data-action="margin-add">添加分组</button>
    </div>
    <table><thead><tr><th>分组</th><th>客户倍率</th><th>上游倍率</th><th>验算结果</th><th></th></tr></thead><tbody>
      ${state.margin.rows.map((r, i) => `<tr>
        <td><input type="text" value="${esc(r.name)}" data-mrow="${i}" data-mfield="name" aria-label="分组名" /></td>
        <td><input type="number" step="0.001" value="${esc(r.customer)}" data-mrow="${i}" data-mfield="customer" aria-label="客户倍率" /></td>
        <td><input type="number" step="0.001" value="${esc(r.upstream)}" data-mrow="${i}" data-mfield="upstream" aria-label="上游倍率" /></td>
        <td id="mres-${i}">${marginCell(r)}</td>
        <td><button type="button" class="btn danger" data-action="margin-del" data-index="${i}" aria-label="删除分组">×</button></td></tr>`).join("")}
    </tbody></table>
    <p class="muted small">只做公式验算。真实毛利还要核对上游账单的币种、缓存、推理和工具计费。</p>
  </section>`;
}

function renderProbeResult(r) {
  const max = Math.max(r.totalMs || 0, 1);
  const segs = [["响应头", r.headersMs], ["首帧事件", r.firstEventMs], ["首段推理", r.firstReasoningMs], ["首字正文", r.firstVisibleTextMs], ["流完成", r.totalMs]];
  const level = (r.diagnosis && r.diagnosis.level) || "bad";
  const badge = { ok: ["ok", "健康"], warn: ["warn", "有隐患"], bad: ["bad", "异常"] }[level];
  return `<div class="probe level-${esc(level)}">
    <div class="kv"><span class="badge ${badge[0]}">${badge[1]}</span><span>协议 <b>${esc(r.protocol)}</b></span><span>模型 <b>${esc(r.model)}</b></span><span>HTTP <b>${esc(r.status ?? "—")}</b></span>${r.upstreamRequestId ? `<span>请求 ID <b class="mono">${esc(r.upstreamRequestId)}</b></span>` : ""}</div>
    <div class="bars">${segs.map(([label, v]) => `<div class="bar"><span>${label}</span><span class="track"><span class="fill ${Number.isFinite(v) ? "" : "none"}" style="width:${Number.isFinite(v) ? Math.max(1, (v / max) * 100).toFixed(1) : 0}%"></span></span><span class="mono">${Number.isFinite(v) ? fmtMs(v) : "未出现"}</span></div>`).join("")}</div>
    <div class="kv"><span>事件 <b>${esc(r.eventCount)}</b></span><span>首帧类型 <b>${esc(r.firstEventType ?? "—")}</b></span><span>空增量 <b>${esc(r.emptyDeltaCount)}</b></span><span>坏帧 <b>${esc(r.sseParseErrors)}</b></span>
      <span>usage <b>${r.hasUsage ? `输入 ${esc(r.usage.input ?? "—")} · 输出 ${esc(r.usage.output ?? "—")} · 推理 ${esc(r.usage.reasoning ?? "—")}` : "缺失"}</b></span></div>
    ${r.previewText ? `<div class="preview">${esc(r.previewText)}</div>` : ""}
    ${r.firstParseError ? `<p class="small muted">首个坏帧：<code>${esc(r.firstParseError)}</code></p>` : ""}
    ${r.error ? `<p class="small status-loss">错误：${esc(r.error)}</p>` : ""}
    <ul class="reasons">${((r.diagnosis && r.diagnosis.notes) || []).map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
  </div>`;
}

function renderHistory() {
  if (!state.history.length) return "";
  const groups = {};
  for (const h of state.history) (groups[`${h.profile} · ${h.protocol}`] ||= []).push(h);
  return `<h3>本次会话采样对照</h3><table><thead><tr><th>档案 · 协议</th><th>次数</th><th>首字中位数</th><th>最快 / 最慢首字</th><th>总耗时中位数</th><th>usage 缺失</th><th>坏帧</th></tr></thead><tbody>
    ${Object.entries(groups).map(([k, list]) => { const ft = list.map((h) => h.firstVisibleTextMs).filter(Number.isFinite); return `<tr><td>${esc(k)}</td><td>${list.length}</td><td>${fmtMs(median(ft))}</td><td>${ft.length ? `${fmtMs(Math.min(...ft))} / ${fmtMs(Math.max(...ft))}` : "—"}</td><td>${fmtMs(median(list.map((h) => h.totalMs)))}</td><td>${list.filter((h) => !h.hasUsage).length}</td><td>${list.reduce((n, h) => n + h.sseParseErrors, 0)}</td></tr>`; }).join("")}
  </tbody></table>`;
}

function renderPorts() {
  const head = pageHead("本机端口", "谁在监听哪个端口、属于哪个项目、是否暴露到全网卡", `<button type="button" class="btn" data-action="ports-refresh" ${state.portsLoading ? "disabled" : ""}>${state.portsLoading ? "读取中…" : "刷新"}</button>`);
  if (state.portsError) return head + `<div class="empty error">读取失败：${esc(state.portsError)}</div>`;
  if (!state.ports) return head + `<div class="empty">正在读取监听端口…</div>`;
  const filters = [["dev", "开发与代理工具"], ["ai", "AI 编程环境"], ["system", "系统与日常应用"], ["all", "全部"]];
  const rows = state.ports.filter((r) => state.portFilter === "all" || r.category === state.portFilter);
  return head + `<section class="toolbar">${filters.map(([k, l]) => `<button type="button" class="btn chip ${state.portFilter === k ? "is-active" : ""}" data-action="ports-filter" data-filter="${k}">${l}（${state.ports.filter((r) => k === "all" || r.category === k).length}）</button>`).join("")}</section>
  <section class="panel">${rows.length ? `<table><thead><tr><th>端口</th><th>暴露范围</th><th>进程</th><th>运行时长</th><th>所属项目 / 工作目录</th><th>命令</th><th></th></tr></thead><tbody>${rows.map((r) => `<tr>
    <td><b>${esc(r.port)}</b></td>
    <td>${r.exposure === "all" ? `<span class="badge warn">全网卡 ${esc(r.addrs.join(" "))}</span>` : `<span class="badge ok">仅本机</span>`}</td>
    <td>${esc(r.process)} <span class="muted small">PID ${esc(r.pid)}</span></td>
    <td>${esc(r.etime || "—")}</td>
    <td>${r.project ? `<b>${esc(r.project)}</b>` : `<span class="muted small mono">${esc(r.cwd || "—")}</span>`}</td>
    <td class="mono small">${esc((r.command || "").slice(0, 140))}</td>
    <td><button type="button" class="btn" data-action="copy" data-text="${esc(`lsof -nP -p ${r.pid} | head -n 40`)}">复制排查命令</button></td></tr>`).join("")}</tbody></table>` : `<p class="muted">这一类没有监听端口。</p>`}</section>`;
}

// ---------- 数据加载 ----------
async function loadScan(refresh) {
  state.loading = true; state.scanError = ""; render();
  try { state.scan = await api(`/api/scan?refresh=${refresh ? 1 : 0}`); } catch (e) { state.scanError = e.message; }
  state.loading = false; render();
}
async function loadSnapshots() { try { state.snapshots = (await api("/api/snapshots")).snapshots; render(); } catch { /* 首页不因快照失败报错 */ } }
async function loadProfiles() { try { state.profiles = (await api("/api/settings")).profiles; render(); } catch { /* 用内置默认 */ } }
async function loadPorts() {
  state.portsLoading = true; state.portsError = ""; render();
  try { state.ports = (await api("/api/ports")).ports; } catch (e) { state.portsError = e.message; }
  state.portsLoading = false; render();
}

// ---------- 交互 ----------
const ACTIONS = {
  nav(d) { state.view = d.view; render(); if (d.view === "ports" && !state.ports) loadPorts(); if (d.view === "diff") loadSnapshots(); },
  refresh() { return loadScan(true); },
  filter(d) { state.filter = d.filter; render(); },
  toggle(d) { state.expanded[d.id] = !state.expanded[d.id]; render(); },
  async handoff(d) {
    const p = projectById(d.id); if (!p) return;
    const text = buildHandoffMarkdown(p);
    const ok = await copyText(text);
    state.modal = { title: `AI 交接底单 · ${p.rel}`, text, hint: ok ? "已复制到剪贴板，直接粘贴给新的 AI 会话。" : "可在下方修改后点「复制」。" };
    render();
  },
  async "copy-modal"() { const ok = await copyText(state.modal ? state.modal.text : ""); notify(ok ? "已复制" : "复制失败，请手动全选复制"); },
  "close-modal"() { state.modal = null; render(); },
  "snap-project"(d) { const p = projectById(d.id); if (!p) return; state.snapProject = p.path; state.view = "diff"; render(); loadSnapshots(); },
  async "create-snapshot"() {
    const projectPath = $("#snap-project").value, note = $("#snap-note").value;
    if (!projectPath) return notify("先选一个项目");
    state.snapProject = projectPath; state.busy = "snap"; render();
    try { const s = await api("/api/snapshots", { method: "POST", body: JSON.stringify({ projectPath, note }) }); notify(`已拍快照：${s.fileCount} 个文件，${fmtBytes(s.totalBytes)}`); await loadSnapshots(); }
    catch (e) { notify(`拍快照失败：${e.message}`); }
    finally { state.busy = ""; render(); }
  },
  async "snap-diff"(d) { state.snapDiff = await api(`/api/snapshots/diff?${q({ id: d.id })}`); render(); },
  async "snap-file"(d) { const r = await api(`/api/snapshots/diff?${q({ id: d.id, file: d.file })}`); state.modal = { title: `快照 → 当前：${d.file}`, lines: r.lines }; render(); },
  async "snap-raw"(d) { const r = await api(`/api/snapshots/file?${q({ id: d.id, file: d.file })}`); state.modal = { title: `快照原文：${d.file}`, text: r.text, hint: "只读查看。需要恢复时复制内容，自己决定写回哪里。" }; render(); },
  async "snap-delete"(d) {
    if (!confirm("删除这张快照？（只删 ~/.config/shoupan 里的记录，不碰项目）")) return;
    await api(`/api/snapshots?${q({ id: d.id })}`, { method: "DELETE" });
    if (state.snapDiff && state.snapDiff.snapshot.id === d.id) state.snapDiff = null;
    await loadSnapshots();
  },
  async compare(d) {
    state.busy = "compare"; render();
    try { state.cloneDiff = await api(`/api/diff?${q({ dirA: d.a, dirB: d.b })}`); } catch (e) { notify(`对比失败：${e.message}`); }
    finally { state.busy = ""; render(); }
  },
  "manual-compare"() { const a = $("#cmp-a").value, b = $("#cmp-b").value; if (!a || !b || a === b) return notify("请选两个不同的目录"); return ACTIONS.compare({ a, b }); },
  async "clone-file"(d) { const c = state.cloneDiff; const r = await api(`/api/file-diff?${q({ dirA: c.dirA, dirB: c.dirB, file: d.file })}`); state.modal = { title: `A → B：${d.file}`, lines: r.lines }; render(); },
  async "git-file"(d) { const p = projectById(d.id); if (!p) return; const r = await api(`/api/git-file-diff?${q({ repo: p.path, file: d.file })}`); state.modal = { title: `${p.name} / ${d.file}`, lines: r.lines }; render(); },
  async "run-probe"() {
    state.profileId = $("#probe-profile").value || state.profileId; state.protocol = $("#probe-protocol").value || state.protocol;
    state.probing = true; state.probeError = ""; render();
    try {
      const { results } = await api("/api/probe-stream", { method: "POST", body: JSON.stringify({ profileId: state.profileId, protocol: state.protocol }) });
      state.probeResults = results;
      const prof = state.profiles.find((p) => p.id === state.profileId);
      for (const r of results) state.history.push({ profile: prof ? prof.name : state.profileId, protocol: r.protocol, firstVisibleTextMs: r.firstVisibleTextMs, totalMs: r.totalMs, hasUsage: r.hasUsage, sseParseErrors: r.sseParseErrors });
    } catch (e) { state.probeError = e.message; }
    state.probing = false; render();
  },
  async "save-profile"() {
    const body = { id: state.editing || undefined, name: $("#pf-name").value, baseUrl: $("#pf-base").value, model: $("#pf-model").value, apiKey: $("#pf-key").value };
    try { state.profiles = (await api("/api/settings", { method: "POST", body: JSON.stringify(body) })).profiles; state.editing = null; notify("档案已保存"); }
    catch (e) { notify(`保存失败：${e.message}`); }
  },
  "edit-profile"(d) { state.editing = d.id; render(); },
  "cancel-edit"() { state.editing = null; render(); },
  async "delete-profile"(d) {
    if (!confirm("删除这个上游档案？")) return;
    state.profiles = (await api("/api/settings", { method: "POST", body: JSON.stringify({ id: d.id, delete: true }) })).profiles;
    if (state.profileId === d.id) state.profileId = "mock-fast";
    render();
  },
  "margin-add"() { state.margin.rows.push({ name: "新分组", customer: 0.1, upstream: 0.08 }); render(); },
  "margin-del"(d) { state.margin.rows.splice(Number(d.index), 1); render(); },
  "ports-filter"(d) { state.portFilter = d.filter; render(); },
  "ports-refresh"() { return loadPorts(); },
  async copy(d) { notify((await copyText(d.text)) ? "已复制" : d.text); },
};

document.addEventListener("click", (e) => {
  const el = e.target && e.target.closest ? e.target.closest("[data-action]") : null;
  if (!el) return;
  const name = el.dataset.action;
  // 点弹窗内部不关闭；只有点遮罩本身或关闭按钮才关
  if (name === "close-modal" && el.classList && el.classList.contains("modal-back") && e.target !== el) return;
  const fn = ACTIONS[name];
  if (fn) Promise.resolve().then(() => fn(el.dataset, el)).catch((err) => notify(err.message));
});
document.addEventListener("input", (e) => {
  const t = e.target; if (!t || !t.dataset) return;
  if (t.dataset.bind === "query") { state.query = t.value; $("#project-list").innerHTML = renderProjectList(); return; }
  if (t.dataset.margin) { state.margin[t.dataset.margin] = t.value; updateMargin(); return; } // 存原始字符串，重渲染不出现 NaN
  if (t.dataset.mrow !== undefined) {
    const row = state.margin.rows[Number(t.dataset.mrow)]; if (!row) return;
    row[t.dataset.mfield] = t.value;
    updateMargin();
  }
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && state.modal) { state.modal = null; render(); } });

function init() { render(); loadScan(false); loadProfiles(); loadSnapshots(); }
init();
