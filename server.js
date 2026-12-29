// 守盘 ShouPan：本地项目防丢巡检、分身对比、护栏快照、流式听诊、本机端口透视。
// 运行：node server.js → http://127.0.0.1:4190/
// 对工作区只读（git 调用带 GIT_OPTIONAL_LOCKS=0，不写 index）；快照与设置只写 ~/.config/shoupan（SHOUPAN_CONFIG_DIR 可改）。
"use strict";
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { execFile } = require("child_process");

const PORT = Number(process.env.SHOUPAN_PORT) || 4190;
const WORKSPACE_ROOT = path.resolve(process.env.SHOUPAN_WORKSPACE || path.join(__dirname, "../.."));
const CONFIG_DIR = process.env.SHOUPAN_CONFIG_DIR || path.join(os.homedir(), ".config", "shoupan");
const SETTINGS_FILE = path.join(CONFIG_DIR, "settings.json");
const SNAPSHOT_DIR = path.join(CONFIG_DIR, "snapshots");
const BLOB_DIR = path.join(SNAPSHOT_DIR, "blobs");

const SKIP_DIRS = new Set(["node_modules", ".git", ".obsidian", ".vite", "dist", "build", "vendor", "__pycache__", ".venv", "venv", "_pages", "target", ".next", ".cache", "coverage", ".go-dev"]);
const BUILD_DIRS = new Set(["node_modules", "dist", "build", ".vite", "vendor", "target", "coverage", "__pycache__", ".cache", ".go-dev", ".next"]);
const PROJECT_MARKERS = new Set(["package.json", "go.mod", "pyproject.toml", "requirements.txt", "Cargo.toml", "index.html", "Makefile", "Dockerfile", "pom.xml", "README.md", "readme.md", "setup.py", "composer.json", "server.js", "main.py", "app.py"]);
const COMMON_SUBDIRS = new Set(["src", "test", "tests", "docs", "public", "data", "scripts", "assets", "frontend", "backend", "deploy", "config", "lib", "bin", "static", "images", "examples", "components", "utils", "server", "client", "web", "app", "api", "pages", "styles", "node_modules", "dist", "build", "logs", "temp", "tmp"]);
const TREASURE_RE = /\.(md|sql|csv|xlsx|pdf|docx?|sqlite|db)$/i;
const SUSPECT_RE = /[;"|$`{}()]|\s{2,}|^\s|\s$/;
const BACKUP_RE = /(-phase\d+)?-backup.*$|-\d+$|[-_](bak|copy).*$/i;
const MAX_FILE = 2 * 1024 * 1024;
const MAX_TEXT = 200 * 1024;
const SENSITIVE_MSG = "[敏感配置文件，守盘已自动拦截正文读取]";

const fail = (status, msg) => Object.assign(new Error(msg), { status });
const shortHash = (s) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 10);
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const statSafe = (p) => { try { return fs.statSync(p); } catch { return null; } };
const realSafe = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
function within(child, parent) { const rel = path.relative(parent, child); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); }

function isSensitivePath(p) {
  p = String(p).replace(/\\/g, "/");
  if (/(^|\/)\.env\.(example|sample|template)$/i.test(p)) return false;
  return [/(^|\/)\.env(\.[^/]+)?$/, /\.(pem|key|p12|pfx)$/i, /(^|\/)id_(rsa|ed25519)(\.pub)?$/, /(^|\/)(credentials|secrets)\.(json|ya?ml|toml|ini)$/i].some((r) => r.test(p));
}

function run(cmd, args, cwd) {
  return new Promise((resolve) => execFile(cmd, args, { cwd, maxBuffer: 32 * 1024 * 1024, timeout: 8000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
    (err, stdout) => resolve({ ok: !err, stdout: String(stdout || "") })));
}
const git = (cwd, ...args) => run("git", ["-c", "core.quotepath=false", "-C", cwd, ...args]);

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

// 递归列文件（跳过依赖/构建目录、符号链接和超过 2MB 的文件）
function walkFiles(root, limit = 4000) {
  const files = []; let truncated = false; const stack = [""];
  while (stack.length && !truncated) {
    const rel = stack.pop(); let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name) || e.name === ".DS_Store") continue;
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) stack.push(r);
      else if (e.isFile()) {
        if (files.length >= limit) { truncated = true; break; }
        const st = statSafe(path.join(root, r));
        if (st && st.size <= MAX_FILE) files.push({ rel: r, size: st.size, mtime: st.mtimeMs });
      }
    }
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : 1));
  return { files, truncated };
}
function hashFile(full) { try { return sha256(fs.readFileSync(full)); } catch { return null; } }

// ---------- 巡检 ----------
function parseStatus(out) {
  const modified = [], untracked = [], ignored = [], deleted = [];
  for (const line of out.split("\n")) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2); let file = line.slice(3);
    if (file.includes(" -> ")) file = file.split(" -> ").pop();
    file = file.replace(/^"(.*)"$/, "$1");
    if (xy === "!!") ignored.push(file);
    else if (xy === "??") untracked.push(file);
    else if (xy.includes("D") && !/[MARCU]/.test(xy)) deleted.push(file);
    else modified.push({ xy: xy.trim(), file });
  }
  const groups = {};
  for (const f of deleted) (groups[f.includes("/") ? f.split("/")[0] + "/" : f] ||= []).push(f);
  const bulkDeletions = [];
  for (const [prefix, list] of Object.entries(groups)) {
    if (list.length >= 10) bulkDeletions.push({ prefix, count: list.length }); // 整目录删除是噪音，折叠
    else list.forEach((file) => modified.push({ xy: "D", file }));
  }
  return { modified, untracked, ignored, bulkDeletions };
}

function classifyIgnored(repo, ignored) {
  const treasures = [], secrets = []; let buildCount = 0;
  const visit = (rel) => {
    if (isSensitivePath(rel)) return secrets.push(rel);
    if (TREASURE_RE.test(rel) || rel.startsWith("docs/")) {
      const st = statSafe(path.join(repo, rel));
      if (st && st.isFile()) return treasures.push({ file: rel, size: st.size, mtime: st.mtimeMs });
    }
    buildCount++;
  };
  for (const item of ignored) {
    if (!item.endsWith("/")) { visit(item); continue; }
    const dir = item.slice(0, -1);
    if (dir.split("/").some((s) => BUILD_DIRS.has(s))) { buildCount++; continue; }
    const walk = (rel, depth) => { // 浅扫两层，每层最多 40 个文件
      let entries; try { entries = fs.readdirSync(path.join(repo, rel), { withFileTypes: true }); } catch { return; }
      let n = 0;
      for (const e of entries) {
        if (e.name === ".DS_Store") continue;
        const r = rel + "/" + e.name;
        if (e.isDirectory()) { if (depth < 2 && !BUILD_DIRS.has(e.name)) walk(r, depth + 1); }
        else if (e.isFile() && n++ < 40) visit(r);
      }
    };
    walk(dir, 1);
  }
  return { treasures: treasures.slice(0, 200), secrets: secrets.slice(0, 100), buildCount };
}

function parseBranches(out) {
  return out.split("\n").filter(Boolean).map((l) => {
    const [name, sha, upstream, track, date, ...rest] = l.split("|");
    return { name, sha, upstream, track, time: Number(date) * 1000 || null, subject: rest.join("|") };
  });
}

function parseWorktrees(out) {
  return out.split("\n\n").map((b) => b.trim()).filter(Boolean).map((b, i) => {
    const wt = { isMain: i === 0 };
    for (const l of b.split("\n")) {
      const [k, ...v] = l.split(" "); const val = v.join(" ");
      if (k === "worktree") wt.path = val;
      else if (k === "HEAD") wt.head = val.slice(0, 9);
      else if (k === "branch") wt.branch = val.replace("refs/heads/", "");
      else if (k === "detached") wt.detached = true;
      else if (k === "prunable") wt.prunableNote = val || "gitdir 指向不存在的位置";
    }
    return wt;
  }).filter((w) => w.path);
}

const parseLast = (out) => { const [ct, ...s] = out.trim().split("|"); return ct ? { time: Number(ct) * 1000, subject: s.join("|") } : null; };

async function scanGit(dir) {
  const [status, branchRef, head, remotes, refs, wtList, last] = await Promise.all([
    git(dir, "status", "--porcelain=v1", "-uall", "--ignored=matching"),
    git(dir, "symbolic-ref", "--short", "-q", "HEAD"),
    git(dir, "rev-parse", "--short", "HEAD"),
    git(dir, "remote", "-v"),
    git(dir, "for-each-ref", "--format=%(refname:short)|%(objectname:short)|%(upstream:short)|%(upstream:track)|%(committerdate:unix)|%(subject)", "refs/heads"),
    git(dir, "worktree", "list", "--porcelain"),
    git(dir, "log", "-1", "--format=%ct|%s"),
  ]);
  const st = parseStatus(status.stdout);
  const ign = classifyIgnored(dir, st.ignored);
  const branches = parseBranches(refs.stdout);
  const branch = branchRef.stdout.trim() || "(分离 HEAD)";
  const current = branches.find((b) => b.name === branch);
  const remoteList = [...new Set(remotes.stdout.split("\n").filter((l) => l.includes("(fetch)")).map((l) => l.split(/\s+/).slice(0, 2).join(" ")))];
  const lastCommit = parseLast(last.stdout);
  const self = realSafe(dir);
  const worktrees = parseWorktrees(wtList.stdout);
  await pool(worktrees, 3, async (wt) => {
    wt.isSelf = realSafe(wt.path) === self;
    wt.exists = fs.existsSync(wt.path);
    wt.prunable = !wt.exists || !!wt.prunableNote;
    wt.inTmp = /^\/(private\/)?tmp\//.test(wt.path);
    wt.hidden = path.basename(wt.path).startsWith(".");
    if (wt.isSelf) { wt.lastCommit = lastCommit; wt.changes = st.modified.length + st.untracked.length; return; }
    if (!wt.exists) return;
    const [l, s] = await Promise.all([git(wt.path, "log", "-1", "--format=%ct|%s"), git(wt.path, "status", "--porcelain=v1", "-uall")]);
    wt.lastCommit = parseLast(l.stdout);
    const p = parseStatus(s.stdout); wt.changes = p.modified.length + p.untracked.length;
  });
  const newerWorktrees = worktrees.filter((w) => !w.isSelf && w.exists && w.lastCommit && lastCommit && w.lastCommit.time > lastCommit.time)
    .sort((a, b) => b.lastCommit.time - a.lastCommit.time);
  return {
    kind: fs.statSync(path.join(dir, ".git")).isDirectory() ? "repo" : "worktree",
    branch, head: head.stdout.trim() || "(无提交)", track: current ? current.track : "", upstream: current ? current.upstream : "",
    remotes: remoteList, lastCommit,
    modified: st.modified.slice(0, 200), modifiedCount: st.modified.length,
    untracked: st.untracked.slice(0, 200), untrackedCount: st.untracked.length,
    bulkDeletions: st.bulkDeletions, treasures: ign.treasures, secrets: ign.secrets, ignoredBuildCount: ign.buildCount,
    unpushedBranches: branches.filter((b) => !b.upstream || /ahead|gone/.test(b.track)),
    worktrees, newerWorktrees,
  };
}

function scanPlain(dir) {
  const { files, truncated } = walkFiles(dir, 3000);
  let latest = 0; const secrets = [];
  for (const f of files) { if (f.mtime > latest) latest = f.mtime; if (isSensitivePath(f.rel)) secrets.push(f.rel); }
  return { kind: "plain", fileCount: files.length, truncated, latestMtime: latest || null, secrets, worktrees: [], newerWorktrees: [] };
}

function assess(p) {
  const danger = [], warn = [];
  if (p.kind === "plain") {
    warn.push("没有 Git 版本管理，改坏或误删无法找回");
    if (p.secrets.length) warn.push(`含 ${p.secrets.length} 个本地敏感配置文件`);
  } else {
    if (p.modifiedCount + p.untrackedCount) danger.push(`${p.modifiedCount} 处修改 · ${p.untrackedCount} 个新文件未提交`);
    if (p.treasures.length) danger.push(`${p.treasures.length} 份被 .gitignore 忽略的文档（git push 带不走）`);
    for (const w of p.newerWorktrees) danger.push(`工作树 ${path.basename(w.path)} 比当前目录更新`);
    const tmp = p.worktrees.filter((w) => w.inTmp && w.exists);
    if (tmp.length) danger.push(`${tmp.length} 个 Worktree 在 /tmp 下，重启 Mac 可能被清空`);
    if (!p.remotes.length) danger.push("没有配置远端仓库，代码只在本机");
    else if (p.unpushedBranches.length) danger.push(`${p.unpushedBranches.length} 个本地分支没有推送到远端`);
    for (const b of p.bulkDeletions) warn.push(`已折叠 ${b.prefix} 下 ${b.count} 项批量删除`);
    const prun = p.worktrees.filter((w) => w.prunable && !w.isSelf);
    if (prun.length) warn.push(`${prun.length} 条失效 Worktree 记录（目录已不存在）`);
    if (p.secrets.length) warn.push(`${p.secrets.length} 个被忽略的敏感配置（只列文件名）`);
  }
  p.riskLevel = danger.length ? "danger" : warn.length ? "warn" : "clean";
  p.riskReasons = [...danger, ...warn];
}

function discover(root) {
  const units = [], dirs = [];
  const visit = (dir, depth) => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (depth > 0) {
      const dotGit = entries.find((e) => e.name === ".git");
      const hidden = path.basename(dir).startsWith(".");
      if (hidden && !dotGit) return; // 隐藏目录只认 git 工作树
      if (!hidden) dirs.push({ path: dir, depth, children: entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name) });
      if (dotGit) return units.push({ path: dir, kind: dotGit.isDirectory() ? "repo" : "worktree" });
      if (entries.some((e) => e.isFile() && PROJECT_MARKERS.has(e.name))) return units.push({ path: dir, kind: "plain" });
    }
    if (depth >= 3) return;
    for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name)) visit(path.join(dir, e.name), depth + 1);
  };
  visit(root, 0);
  return { units, dirs };
}

function scanAnomalies(root) {
  const out = [];
  const visit = (dir, depth) => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 2 && !SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) visit(full, depth + 1); continue; }
      if (!e.isFile()) continue;
      const st = statSafe(full); if (!st) continue;
      const rel = path.relative(root, full);
      if (st.size === 0 && SUSPECT_RE.test(e.name)) out.push({ type: "zero-byte-suspect", rel, size: 0, mtime: st.mtimeMs, reason: "0 字节，文件名像命令片段，多半是 shell 重定向写错留下的残骸" });
      else if (/\.(zip|tar\.gz|tgz)$/i.test(e.name) && st.size >= 100 * 1024) out.push({ type: "archive-backup", rel, size: st.size, mtime: st.mtimeMs, reason: "散落的压缩备份包，不在任何版本管理里" });
    }
  };
  visit(root, 0);
  return out;
}

function discoverCloneGroups(projects, dirs) {
  const groups = [], seen = new Set();
  const add = (kind, label, members) => {
    const key = members.map((m) => m.path).sort().join("\n");
    if (members.length < 2 || seen.has(key) || groups.length >= 40) return;
    seen.add(key); groups.push({ id: shortHash(key), kind, label, members });
  };
  for (const p of projects) {
    const alive = p.worktrees.filter((w) => w.exists && !w.isSelf);
    if (alive.length) add("worktree", `${p.name} 的 Git 工作树家族`, [{ path: p.path, name: `${p.name}（当前）`, note: p.branch }, ...alive.map((w) => ({ path: w.path, name: path.basename(w.path), note: w.branch || w.head }))]);
  }
  const byBase = {};
  for (const d of dirs) { const base = path.basename(d.path).replace(BACKUP_RE, ""); if (base) (byBase[path.dirname(d.path) + "\n" + base] ||= []).push(d); }
  for (const [key, list] of Object.entries(byBase)) if (list.length > 1) add("backup", `${key.split("\n")[1]} 的备份分身`, list.map((d) => ({ path: d.path, name: path.basename(d.path) })));
  const sigs = dirs.filter((d) => d.depth <= 2).map((d) => ({ d, names: new Set(d.children.filter((n) => n.length >= 4 && !COMMON_SUBDIRS.has(n.toLowerCase()))) })).filter((s) => s.names.size >= 2);
  for (let i = 0; i < sigs.length; i++) for (let j = i + 1; j < sigs.length; j++) {
    const a = sigs[i], b = sigs[j];
    if (within(a.d.path, b.d.path) || within(b.d.path, a.d.path)) continue;
    const shared = [...a.names].filter((n) => b.names.has(n));
    if (shared.length >= 2 && shared.length >= 0.5 * Math.min(a.names.size, b.names.size))
      add("twin", `${path.basename(a.d.path)} ↔ ${path.basename(b.d.path)} 结构相同（${shared.slice(0, 3).join("、")}）`, [a.d, b.d].map((d) => ({ path: d.path, name: path.basename(d.path) })));
  }
  return groups;
}

const allowedExtra = new Set(); // 工作区外、但属于已扫描仓库的工作树（如 /private/tmp 下的）
let cache = null;
async function scanWorkspace(root = WORKSPACE_ROOT, refresh = false) {
  if (!refresh && cache && cache.root === root && Date.now() - cache.at < 5000) return cache.data;
  const t0 = Date.now();
  const { units, dirs } = discover(root);
  const finish = (u, info) => Object.assign(info, { id: shortHash(u.path), path: u.path, name: path.basename(u.path), rel: path.relative(root, u.path) || path.basename(u.path) });
  const projects = await pool(units.filter((u) => u.kind === "repo"), 6, async (u) => finish(u, await scanGit(u.path)));
  const family = new Set(projects.flatMap((p) => p.worktrees.map((w) => realSafe(w.path))));
  const rest = units.filter((u) => u.kind === "plain" || !family.has(realSafe(u.path)));
  projects.push(...await pool(rest, 6, async (u) => finish(u, u.kind === "plain" ? scanPlain(u.path) : await scanGit(u.path))));
  const order = { danger: 0, warn: 1, clean: 2 };
  projects.forEach(assess);
  projects.sort((a, b) => order[a.riskLevel] - order[b.riskLevel] || a.rel.localeCompare(b.rel, "zh-CN"));
  for (const p of projects) for (const w of p.worktrees) if (w.exists) allowedExtra.add(realSafe(w.path));
  const anomalies = scanAnomalies(root);
  const data = {
    workspaceRoot: root, scannedAt: Date.now(), durationMs: Date.now() - t0,
    summary: {
      projectCount: projects.length,
      dangerCount: projects.filter((p) => p.riskLevel === "danger").length,
      warnCount: projects.filter((p) => p.riskLevel === "warn").length,
      treasureCount: projects.reduce((n, p) => n + (p.treasures ? p.treasures.length : 0), 0),
      worktreeAlerts: projects.reduce((n, p) => n + p.newerWorktrees.length + p.worktrees.filter((w) => !w.isSelf && (w.prunable || w.inTmp)).length, 0),
      anomalyCount: anomalies.length,
    },
    anomalies, projects, cloneGroups: discoverCloneGroups(projects, dirs),
  };
  cache = { root, at: Date.now(), data };
  return data;
}

// ---------- 路径校验 ----------
function safeDir(p) {
  if (!p || typeof p !== "string" || p.includes("\0")) throw fail(400, "缺少目录路径");
  let real; try { real = fs.realpathSync(p); } catch { throw fail(404, "目录不存在"); }
  if (!fs.statSync(real).isDirectory()) throw fail(400, "不是目录");
  if (within(real, realSafe(WORKSPACE_ROOT)) || [...allowedExtra].some((x) => within(real, x))) return real;
  throw fail(403, "只允许访问工作区内的目录");
}
function safeJoin(dir, rel) {
  if (!rel || typeof rel !== "string" || rel.includes("\0")) throw fail(400, "缺少文件路径");
  const full = path.resolve(dir, rel);
  if (!within(full, dir) || (fs.existsSync(full) && !within(realSafe(full), realSafe(dir)))) throw fail(400, "路径越界");
  return full;
}

// ---------- 对比 ----------
function compareDirectories(dirA, dirB) {
  const A = walkFiles(dirA), B = walkFiles(dirB);
  const mapB = new Map(B.files.map((f) => [f.rel, f]));
  const item = (fa, fb) => { const rel = (fa || fb).rel; return { relPath: rel, sizeA: fa ? fa.size : null, sizeB: fb ? fb.size : null, mtimeA: fa ? fa.mtime : null, mtimeB: fb ? fb.mtime : null, sensitive: isSensitivePath(rel) }; };
  const onlyInA = [], onlyInB = [], modified = []; let identicalCount = 0;
  for (const fa of A.files) {
    const fb = mapB.get(fa.rel);
    if (!fb) { onlyInA.push(item(fa, null)); continue; }
    mapB.delete(fa.rel);
    if (fa.size === fb.size && hashFile(path.join(dirA, fa.rel)) === hashFile(path.join(dirB, fb.rel))) identicalCount++;
    else modified.push(item(fa, fb));
  }
  for (const fb of mapB.values()) onlyInB.push(item(null, fb));
  return { dirA, dirB, identicalCount, onlyInA, onlyInB, modified, truncated: A.truncated || B.truncated };
}

function readText(full) {
  const st = statSafe(full);
  if (!st || !st.isFile()) return { exists: false, text: "" };
  if (st.size > MAX_TEXT) return { exists: true, tooBig: true, size: st.size, text: "" };
  const buf = fs.readFileSync(full);
  if (buf.includes(0)) return { exists: true, binary: true, size: st.size, text: "" };
  return { exists: true, size: st.size, text: buf.toString("utf8") };
}

function computeUnifiedDiff(textA, textB) {
  const a = textA === "" ? [] : textA.split("\n"), b = textB === "" ? [] : textB.split("\n");
  let pre = 0; while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0; while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const ma = a.slice(pre, a.length - suf), mb = b.slice(pre, b.length - suf);
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push(["ctx", i, i]);
  if (ma.length <= 1200 && mb.length <= 1200) {
    const n = ma.length, m = mb.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = ma[i] === mb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (ma[i] === mb[j]) { ops.push(["ctx", pre + i, pre + j]); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push(["del", pre + i++, null]);
      else ops.push(["add", null, pre + j++]);
    }
    while (i < n) ops.push(["del", pre + i++, null]);
    while (j < m) ops.push(["add", null, pre + j++]);
  } else {
    // shortcut: 中段超过 1200 行时整段标删再标增，不做精细对齐；真遇到大文件精读再换 Myers 算法
    ma.forEach((_, i) => ops.push(["del", pre + i, null]));
    mb.forEach((_, j) => ops.push(["add", null, pre + j]));
  }
  for (let k = 0; k < suf; k++) ops.push(["ctx", a.length - suf + k, b.length - suf + k]);
  if (!ops.some((o) => o[0] !== "ctx")) return [{ type: "meta", text: "内容完全相同" }];
  const keep = new Array(ops.length).fill(false);
  ops.forEach((op, k) => { if (op[0] !== "ctx") for (let d = -3; d <= 3; d++) if (ops[k + d]) keep[k + d] = true; });
  const lines = []; let skipped = 0;
  ops.forEach((op, k) => {
    if (!keep[k]) { skipped++; return; }
    if (skipped) { lines.push({ type: "meta", text: `⋯ ${skipped} 行相同` }); skipped = 0; }
    const [type, ia, ib] = op;
    lines.push({ type, text: type === "add" ? b[ib] : a[ia], lineA: ia === null ? null : ia + 1, lineB: ib === null ? null : ib + 1 });
  });
  if (skipped) lines.push({ type: "meta", text: `⋯ ${skipped} 行相同` });
  return lines;
}

function textPairDiff(a, b) {
  if (a.binary || b.binary || a.tooBig || b.tooBig) return [{ type: "meta", text: `二进制或超过 200KB，只比较大小：A ${a.exists ? a.size + " 字节" : "不存在"} / B ${b.exists ? b.size + " 字节" : "不存在"}` }];
  return computeUnifiedDiff(a.text, b.text);
}

function fileDiff(dirA, dirB, rel) {
  if (isSensitivePath(rel)) return { sensitive: true, lines: [{ type: "meta", text: SENSITIVE_MSG }] };
  return { lines: textPairDiff(readText(safeJoin(dirA, rel)), readText(safeJoin(dirB, rel))) };
}

function parseGitDiff(out) {
  return out.split("\n").slice(0, 3000).map((text) => ({
    type: /^(diff |index |--- |\+\+\+ |@@|new file|deleted file|similarity|rename )/.test(text) ? "meta" : text[0] === "+" ? "add" : text[0] === "-" ? "del" : "ctx",
    text: /^[+\- ]/.test(text) && !/^(--- |\+\+\+ )/.test(text) ? text.slice(1) : text,
  }));
}

async function gitFileDiff(repo, rel) {
  if (isSensitivePath(rel)) return { sensitive: true, lines: [{ type: "meta", text: SENSITIVE_MSG }] };
  const full = safeJoin(repo, rel);
  const d = await git(repo, "diff", "HEAD", "--no-color", "--", rel);
  if (d.ok && d.stdout.trim()) return { mode: "diff", lines: parseGitDiff(d.stdout) };
  const t = readText(full);
  if (!t.exists) return { mode: "missing", lines: [{ type: "meta", text: "工作区里没有这个文件" }] };
  if (t.binary || t.tooBig) return { mode: "preview", lines: [{ type: "meta", text: `二进制或超过 200KB（${t.size} 字节），不预览` }] };
  return { mode: "preview", lines: [{ type: "meta", text: "未跟踪 / 被忽略的文件，只读预览前 200 行" }, ...t.text.split("\n").slice(0, 200).map((text, i) => ({ type: "ctx", text, lineB: i + 1 }))] };
}

// ---------- 护栏快照（内容寻址 + gzip，自动去重） ----------
function snapshotFiles(dir) { const { files, truncated } = walkFiles(dir, 8000); return { files: files.filter((f) => !isSensitivePath(f.rel)), truncated }; }
const snapMeta = ({ files, ...meta }) => meta;

function createSnapshot(projectPath, note) {
  const dir = safeDir(projectPath);
  const { files, truncated } = snapshotFiles(dir);
  fs.mkdirSync(BLOB_DIR, { recursive: true, mode: 0o700 });
  let totalBytes = 0; const list = [];
  for (const f of files) {
    let buf; try { buf = fs.readFileSync(path.join(dir, f.rel)); } catch { continue; }
    const hash = sha256(buf), blob = path.join(BLOB_DIR, hash + ".gz");
    if (!fs.existsSync(blob)) fs.writeFileSync(blob, zlib.gzipSync(buf), { mode: 0o600 });
    totalBytes += buf.length;
    list.push({ relPath: f.rel, hash, size: buf.length, mtime: f.mtime });
  }
  const id = new Date().toISOString().replace(/[:.]/g, "-") + "-" + crypto.randomBytes(3).toString("hex");
  const manifest = { id, projectPath: dir, projectName: path.basename(dir), note: String(note || "").slice(0, 200), createdAt: Date.now(), fileCount: list.length, totalBytes, truncated, files: list };
  fs.writeFileSync(path.join(SNAPSHOT_DIR, id + ".json"), JSON.stringify(manifest), { mode: 0o600 });
  return snapMeta(manifest);
}

function loadManifest(id) {
  if (!/^[\w-]{1,80}$/.test(String(id))) throw fail(400, "快照编号不合法");
  try { return JSON.parse(fs.readFileSync(path.join(SNAPSHOT_DIR, id + ".json"), "utf8")); } catch { throw fail(404, "快照不存在"); }
}
function manifests() {
  let names; try { names = fs.readdirSync(SNAPSHOT_DIR).filter((n) => n.endsWith(".json")); } catch { return []; }
  return names.map((n) => { try { return JSON.parse(fs.readFileSync(path.join(SNAPSHOT_DIR, n), "utf8")); } catch { return null; } }).filter(Boolean);
}
const listSnapshots = () => manifests().map(snapMeta).sort((a, b) => b.createdAt - a.createdAt);
function readBlob(hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw fail(400, "内容编号不合法");
  return zlib.gunzipSync(fs.readFileSync(path.join(BLOB_DIR, hash + ".gz")));
}
function blobText(hash) {
  const buf = readBlob(hash);
  if (buf.includes(0)) return { exists: true, binary: true, size: buf.length, text: "" };
  if (buf.length > MAX_TEXT) return { exists: true, tooBig: true, size: buf.length, text: "" };
  return { exists: true, size: buf.length, text: buf.toString("utf8") };
}

function diffSnapshot(id, file) {
  const m = loadManifest(id);
  if (file) {
    if (isSensitivePath(file)) return { sensitive: true, lines: [{ type: "meta", text: SENSITIVE_MSG }] };
    const f = m.files.find((x) => x.relPath === file);
    return { lines: textPairDiff(f ? blobText(f.hash) : { exists: false, text: "" }, readText(safeJoin(m.projectPath, file))) };
  }
  const cur = new Map(snapshotFiles(m.projectPath).files.map((f) => [f.rel, f]));
  const added = [], removed = [], modified = []; let unchanged = 0;
  for (const f of m.files) {
    const c = cur.get(f.relPath);
    if (!c) { removed.push(f.relPath); continue; }
    cur.delete(f.relPath);
    if (c.size === f.size && (c.mtime === f.mtime || hashFile(path.join(m.projectPath, f.relPath)) === f.hash)) unchanged++;
    else modified.push(f.relPath);
  }
  for (const rel of cur.keys()) added.push(rel);
  return { snapshot: snapMeta(m), added, removed, modified, unchanged };
}

function getSnapshotFile(id, rel) {
  const m = loadManifest(id);
  if (isSensitivePath(rel)) return { sensitive: true, text: SENSITIVE_MSG };
  const f = m.files.find((x) => x.relPath === rel);
  if (!f) throw fail(404, "快照里没有这个文件");
  const t = blobText(f.hash);
  return { text: t.binary || t.tooBig ? `（二进制或超过 200KB，${t.size} 字节，不显示）` : t.text };
}

function deleteSnapshot(id) {
  loadManifest(id);
  fs.unlinkSync(path.join(SNAPSHOT_DIR, id + ".json"));
  const used = new Set(manifests().flatMap((m) => m.files.map((f) => f.hash)));
  for (const n of fs.readdirSync(BLOB_DIR)) if (!used.has(n.replace(/\.gz$/, ""))) fs.unlinkSync(path.join(BLOB_DIR, n));
  return { ok: true };
}

// ---------- 模型档案（API Key 只在本机配置文件，接口只返回掩码） ----------
const BUILTIN_PROFILES = [
  { id: "mock-fast", name: "内置仿真 · 极速健康流", baseUrl: "builtin://mock", model: "fast", builtin: true },
  { id: "mock-slow", name: "内置仿真 · 推理阻塞慢流", baseUrl: "builtin://mock", model: "slow-group", builtin: true },
  { id: "mock-broken", name: "内置仿真 · 坏帧无 Usage 异常流", baseUrl: "builtin://mock", model: "broken-sse", builtin: true },
];
function loadSettings() { try { const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")); return { profiles: Array.isArray(s.profiles) ? s.profiles : [] }; } catch { return { profiles: [] }; } }
function saveSettings(s) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.chmodSync(SETTINGS_FILE, 0o600);
}
const maskKey = (k) => (!k ? "" : k.length > 8 ? `${k.slice(0, 3)}••••${k.slice(-4)}` : "••••");
const publicProfiles = () => [...BUILTIN_PROFILES, ...loadSettings().profiles.map(({ apiKey, ...p }) => ({ ...p, hasKey: !!apiKey, maskedKey: maskKey(apiKey) }))];
function updateProfile(body) {
  const s = loadSettings();
  if (body.delete) { s.profiles = s.profiles.filter((p) => p.id !== body.id); saveSettings(s); return publicProfiles(); }
  const name = String(body.name || "").trim(), baseUrl = String(body.baseUrl || "").trim(), model = String(body.model || "").trim(), apiKey = String(body.apiKey || "").trim();
  if (!name || name.length > 60) throw fail(400, "名称 1–60 字");
  let u; try { u = new URL(baseUrl); } catch { throw fail(400, "接口地址不是合法 URL"); }
  if (!/^https?:$/.test(u.protocol) || baseUrl.length > 200) throw fail(400, "接口地址需为 http(s)，200 字以内");
  if (!model || model.length > 100) throw fail(400, "模型名 1–100 字");
  if (apiKey.length > 500) throw fail(400, "API Key 过长");
  const old = s.profiles.find((p) => p.id === body.id);
  const next = { id: old ? old.id : "p-" + crypto.randomBytes(4).toString("hex"), name, baseUrl, model, apiKey: apiKey || (old ? old.apiKey : "") };
  s.profiles = old ? s.profiles.map((p) => (p.id === old.id ? next : p)) : [...s.profiles, next];
  saveSettings(s);
  return publicProfiles();
}
function resolveProfile(id) {
  const p = BUILTIN_PROFILES.find((x) => x.id === id) || loadSettings().profiles.find((x) => x.id === id);
  if (!p) throw fail(404, "档案不存在");
  return p;
}

// ---------- 内置 SSE 仿真 ----------
const rsp = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
const chat = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const START = (p) => (p === "chat" ? chat({ choices: [{ delta: { role: "assistant" } }] }) : rsp("response.created", { response: { id: "resp_mock" } }));
const TXT = (p, t) => (p === "chat" ? chat({ choices: [{ delta: { content: t } }] }) : rsp("response.output_text.delta", { delta: t }));
const RSN = (p, t) => (p === "chat" ? chat({ choices: [{ delta: { reasoning_content: t } }] }) : rsp("response.reasoning_summary_text.delta", { delta: t }));
const END = (p, usage) => (p === "chat"
  ? (usage ? chat({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 8 } } }) : "") + "data: [DONE]\n\n"
  : usage ? rsp("response.completed", { response: { usage: { input_tokens: 12, output_tokens: 30, output_tokens_details: { reasoning_tokens: 8 } } } }) : "");
const MOCK = {
  fast: { headers: 15, frames: (p) => [[25, START(p)], [20, TXT(p, "你好，")], [15, TXT(p, "我是仿真模型，")], [15, TXT(p, "链路健康。")], [10, END(p, true)]] },
  "slow-group": { headers: 25, frames: (p) => [[55, RSN(p, "正在思考…")], [200, RSN(p, "继续推理…")], [370, TXT(p, "终于开始回答，")], [20, TXT(p, "慢在推理阶段。")], [10, END(p, true)]] },
  "broken-sse": { headers: 15, frames: (p) => [[20, START(p)], [10, TXT(p, "")], [10, 'data: {"broken":\n\n'], [15, TXT(p, "坏帧之后的正文。")], [10, END(p, false)]] },
};
function mockSse(req, res, url) {
  req.resume();
  const mode = MOCK[url.searchParams.get("mode")] ? url.searchParams.get("mode") : "fast";
  const proto = url.searchParams.get("proto") === "chat" ? "chat" : "responses";
  const frames = MOCK[mode].frames(proto);
  setTimeout(() => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "x-request-id": `mock-${mode}-${proto}` });
    let k = 0;
    const next = () => { if (k >= frames.length) return res.end(); const [d, s] = frames[k++]; setTimeout(() => { if (!res.writableEnded) { res.write(s); next(); } }, d); };
    next();
  }, MOCK[mode].headers);
}

// ---------- 流式听诊 ----------
function diagnose(r) {
  const notes = []; let level = "ok";
  const bad = (t) => { notes.push(t); level = "bad"; }, warn = (t) => { notes.push(t); if (level === "ok") level = "warn"; };
  if (r.error && r.status === null) { bad(`连接失败：${r.error}`); return { level, notes }; }
  if (r.status !== null && (r.status < 200 || r.status >= 300)) { bad(`HTTP ${r.status}：上游拒绝了请求（看下方错误正文：Key、模型名、分组或协议是否支持）`); return { level, notes }; }
  if (r.error) bad(`流中返回错误：${r.error}`);
  if (r.sseParseErrors) bad(`有 ${r.sseParseErrors} 帧 SSE 无法解析（粘包 / 截断），客户端可能丢字或直接报错`);
  if (!r.hasUsage) warn("流结束没有返回 usage，计费只能估算，可能漏记或错记");
  if (r.firstVisibleTextMs === null) bad("整条流没有任何可见正文");
  if (r.emptyDeltaCount) warn(`${r.emptyDeltaCount} 帧空增量（不影响结果，但会让“首字时间”统计偏早）`);
  if (r.headersMs > 3000) warn(`等响应头就用了 ${(r.headersMs / 1000).toFixed(1)}s：排队、网络或上游接入慢，先查账号线路`);
  const gap = r.firstVisibleTextMs !== null && r.firstEventMs !== null ? r.firstVisibleTextMs - r.firstEventMs : 0;
  if (gap >= 500 && gap > 0.6 * r.firstVisibleTextMs) warn(`首帧到首字正文隔了 ${(gap / 1000).toFixed(2)}s：时间主要耗在推理 / 长输入，不是网关`);
  if (!notes.length) notes.push("链路健康：响应头、首帧、正文、usage 都正常");
  return { level, notes };
}

async function probeOnce({ baseUrl, protocol, model, apiKey, prompt, maxTokens }, origin) {
  const proto = protocol === "chat" ? "chat" : "responses";
  const mock = baseUrl === "builtin://mock";
  const url = mock ? `${origin}/api/mock-sse?mode=${encodeURIComponent(model)}&proto=${proto}` : `${String(baseUrl).replace(/\/+$/, "")}/${proto === "chat" ? "chat/completions" : "responses"}`;
  const text = prompt || "用一句话介绍你自己。", max = maxTokens || 64;
  const body = proto === "chat"
    ? { model, messages: [{ role: "user", content: text }], stream: true, stream_options: { include_usage: true }, max_completion_tokens: max }
    : { model, input: text, stream: true, max_output_tokens: max };
  const r = { protocol: proto, url: mock ? `builtin://mock/${model}` : url, model, status: null, upstreamRequestId: null, headersMs: null, firstEventMs: null, firstEventType: null, firstReasoningMs: null, firstVisibleTextMs: null, totalMs: null, eventCount: 0, emptyDeltaCount: 0, sseParseErrors: 0, firstParseError: null, hasUsage: false, usage: null, previewText: "", error: null };
  const t0 = performance.now(), ms = () => Math.round((performance.now() - t0) * 10) / 10;
  let ev = null;
  const onLine = (line) => {
    if (line === "") { ev = null; return; }
    if (line.startsWith("event:")) { ev = line.slice(6).trim(); return; }
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim(); r.eventCount++;
    let obj = null;
    if (data !== "[DONE]") { try { obj = JSON.parse(data); } catch { r.sseParseErrors++; r.firstParseError ??= data.slice(0, 120); } }
    if (r.firstEventMs === null) { r.firstEventMs = ms(); r.firstEventType = (obj && obj.type) || ev || (data === "[DONE]" ? "[DONE]" : "data"); }
    if (!obj || typeof obj !== "object") return;
    let reasoning = "", delta = null;
    const cd = obj.choices && obj.choices[0] && obj.choices[0].delta;
    if (cd) { reasoning = cd.reasoning_content || cd.reasoning || ""; delta = cd.content || null; if (!reasoning && !delta && !cd.role && !cd.tool_calls) r.emptyDeltaCount++; }
    const type = obj.type || ev || "";
    if (/reasoning/.test(type) && typeof obj.delta === "string") reasoning = obj.delta;
    if (type === "response.output_text.delta") { delta = obj.delta || null; if (!delta) r.emptyDeltaCount++; }
    if (reasoning && r.firstReasoningMs === null) r.firstReasoningMs = ms();
    if (delta) { if (r.firstVisibleTextMs === null) r.firstVisibleTextMs = ms(); if (r.previewText.length < 240) r.previewText = (r.previewText + delta).slice(0, 240); }
    const u = obj.usage || (obj.response && obj.response.usage);
    if (u) {
      r.hasUsage = true;
      r.usage = { input: u.input_tokens ?? u.prompt_tokens ?? null, output: u.output_tokens ?? u.completion_tokens ?? null, reasoning: (u.output_tokens_details || u.completion_tokens_details || {}).reasoning_tokens ?? null };
    }
    if (obj.error && !r.error) r.error = String(obj.error.message || JSON.stringify(obj.error)).slice(0, 300);
  };
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...(apiKey && { Authorization: `Bearer ${apiKey}` }) }, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
    r.headersMs = ms(); r.status = res.status;
    r.upstreamRequestId = res.headers.get("x-request-id") || res.headers.get("cf-ray") || null;
    if (!res.ok) r.error = (await res.text()).slice(0, 400);
    else {
      const reader = res.body.getReader(), dec = new TextDecoder(); let buf = "";
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i).replace(/\r$/, "")); buf = buf.slice(i + 1); }
      }
      if (buf) onLine(buf.replace(/\r$/, ""));
    }
  } catch (e) { r.error = e.name === "TimeoutError" ? "90 秒超时" : (e.cause && e.cause.message) || e.message; }
  r.totalMs = ms();
  r.diagnosis = diagnose(r);
  return r;
}

async function probeSseEndpoint(opts, origin) {
  const protocols = opts.protocol === "both" ? ["responses", "chat"] : [opts.protocol === "chat" ? "chat" : "responses"];
  const results = [];
  for (const protocol of protocols) results.push(await probeOnce({ ...opts, protocol }, origin));
  return { results };
}

// ---------- 本机端口 ----------
const AI_RE = /antigravity|language_server|cursor|^code\b|codex|claude|windsurf|copilot/i;
const DEV_RE = /^(node|go|python\d*(\.\d+)?|ruby|java|deno|bun|php|magpie|macpacket|caddy|docker|com\.docke|redis|postgres|mysqld?|mongod|nginx|vite|uvicorn|gunicorn|ollama|clash|mihomo|v2ray|xray|sing-box|surge|esbuild|beam\.smp|dotnet|cloudflared|frpc|ssh)/i;
function parseLsofOutput(lsofText, psText, cwdText, rootDir) {
  const ps = {}, cwd = {};
  for (const l of String(psText).split("\n")) { const m = l.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/); if (m) ps[m[1]] = { etime: m[2], command: m[3].trim() }; }
  let pid = null;
  for (const l of String(cwdText).split("\n")) { if (l[0] === "p") pid = l.slice(1); else if (l[0] === "n" && pid) cwd[pid] = l.slice(1); }
  const map = new Map();
  for (const l of String(lsofText).split("\n").slice(1)) {
    const parts = l.trim().split(/\s+/); if (parts.length < 9) continue;
    const name = parts[8], idx = name.lastIndexOf(":"); if (idx < 0) continue;
    const port = Number(name.slice(idx + 1)), addr = name.slice(0, idx); if (!port) continue;
    const key = parts[1] + ":" + port;
    const row = map.get(key) || { port, pid: Number(parts[1]), process: parts[0].replace(/\\x20/g, " "), user: parts[2], addrs: [] };
    if (!row.addrs.includes(addr)) row.addrs.push(addr);
    map.set(key, row);
  }
  const root = realSafe(rootDir);
  return [...map.values()].map((r) => {
    const info = ps[r.pid] || {}, dir = cwd[r.pid] || "";
    const command = info.command || "";
    const exe = path.basename(command.split(" ")[0] || "");
    const category = AI_RE.test(r.process) || AI_RE.test(exe) ? "ai" : DEV_RE.test(r.process) || DEV_RE.test(exe) ? "dev" : "system";
    let project = "";
    if (dir && dir !== "/" && within(dir, root)) project = path.relative(root, dir).split(path.sep).slice(0, 3).join("/") || path.basename(root);
    else if (command.includes(root + path.sep)) project = command.split(root + path.sep)[1].split(/[\s/]/).slice(0, 2).join("/");
    return { ...r, exposure: r.addrs.some((a) => a === "*" || a === "0.0.0.0" || a === "[::]") ? "all" : "local", etime: info.etime || "", command, cwd: dir, category, project };
  }).sort((a, b) => a.port - b.port);
}
async function listListeningPorts(rootDir = WORKSPACE_ROOT) {
  const ls = await run("/usr/sbin/lsof", ["-iTCP", "-sTCP:LISTEN", "-P", "-n"]);
  const pids = [...new Set(ls.stdout.split("\n").slice(1).map((l) => l.trim().split(/\s+/)[1]).filter((p) => /^\d+$/.test(p)))];
  if (!pids.length) return { ports: [], available: ls.ok || ls.stdout !== "" };
  const [ps, cwd] = await Promise.all([run("/bin/ps", ["-o", "pid=,etime=,command=", "-p", pids.join(",")]), run("/usr/sbin/lsof", ["-a", "-d", "cwd", "-p", pids.join(","), "-Fn"])]);
  return { ports: parseLsofOutput(ls.stdout, ps.stdout, cwd.stdout, rootDir), available: true };
}

// ---------- HTTP ----------
const STATIC = { "/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/styles.css": "styles.css" };
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
function send(res, status, data) { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(data)); }
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > 65536) { reject(fail(413, "请求体过大")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { reject(fail(400, "JSON 格式错误")); } });
    req.on("error", reject);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  const hostHeader = String(req.headers.host || "");
  if (!["127.0.0.1", "localhost"].includes(hostHeader.replace(/:\d+$/, ""))) return send(res, 403, { error: "只接受本机访问" }); // 挡 DNS 重绑定
  if (req.method !== "GET" && req.method !== "HEAD") {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${hostHeader}`) return send(res, 403, { error: "拒绝跨站请求" });
    if (!String(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "需要 application/json" });
  }
  const p = url.pathname, q = (k) => url.searchParams.get(k) || "", M = req.method;
  if (M === "GET" && STATIC[p]) {
    const file = path.join(__dirname, STATIC[p]);
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)], "Cache-Control": "no-store" });
    return res.end(fs.readFileSync(file));
  }
  if (p === "/api/mock-sse") return mockSse(req, res, url);
  if (M === "GET" && p === "/api/scan") return send(res, 200, await scanWorkspace(WORKSPACE_ROOT, q("refresh") === "1"));
  if (M === "GET" && p === "/api/git-file-diff") return send(res, 200, await gitFileDiff(safeDir(q("repo")), q("file")));
  if (M === "GET" && p === "/api/diff") return send(res, 200, compareDirectories(safeDir(q("dirA")), safeDir(q("dirB"))));
  if (M === "GET" && p === "/api/file-diff") return send(res, 200, fileDiff(safeDir(q("dirA")), safeDir(q("dirB")), q("file")));
  if (p === "/api/snapshots") {
    if (M === "GET") return send(res, 200, { snapshots: listSnapshots() });
    if (M === "POST") { const b = await readJson(req); return send(res, 200, createSnapshot(b.projectPath, b.note)); }
    if (M === "DELETE") return send(res, 200, deleteSnapshot(q("id")));
  }
  if (M === "GET" && p === "/api/snapshots/diff") return send(res, 200, diffSnapshot(q("id"), q("file")));
  if (M === "GET" && p === "/api/snapshots/file") return send(res, 200, getSnapshotFile(q("id"), q("file")));
  if (p === "/api/settings") {
    if (M === "GET") return send(res, 200, { profiles: publicProfiles() });
    if (M === "POST") return send(res, 200, { profiles: updateProfile(await readJson(req)) });
  }
  if (M === "POST" && p === "/api/probe-stream") {
    const b = await readJson(req);
    const prof = resolveProfile(b.profileId);
    return send(res, 200, await probeSseEndpoint({ ...prof, protocol: b.protocol, prompt: typeof b.prompt === "string" ? b.prompt.slice(0, 500) : "" }, `http://127.0.0.1:${server.address().port}`));
  }
  if (M === "GET" && p === "/api/ports") return send(res, 200, await listListeningPorts());
  send(res, 404, { error: "没有这个接口" });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => { if (!res.headersSent) send(res, e.status || 500, { error: e.message }); else res.end(); });
});

if (require.main === module) {
  server.on("error", (e) => { console.error(e.code === "EADDRINUSE" ? `端口 ${PORT} 已被占用（守盘可能已在运行）：打开 http://127.0.0.1:${PORT}/` : e.message); process.exit(1); });
  server.listen(PORT, "127.0.0.1", () => console.log(`守盘已启动：http://127.0.0.1:${PORT}/  巡检目录：${WORKSPACE_ROOT}`));
}

module.exports = {
  server, isSensitivePath, scanWorkspace, discoverCloneGroups, compareDirectories, computeUnifiedDiff, fileDiff, gitFileDiff,
  createSnapshot, listSnapshots, diffSnapshot, getSnapshotFile, deleteSnapshot, probeSseEndpoint, parseLsofOutput, listListeningPorts,
  parseStatus, loadSettings, SETTINGS_FILE, SNAPSHOT_DIR, BLOB_DIR, WORKSPACE_ROOT,
};
