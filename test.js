// 运行：node test.js。在临时目录里造 git 仓库 / 工作树 / 备份分身，不碰真实工作区和 ~/.config/shoupan。
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const vm = require("vm");
const { execFileSync } = require("child_process");

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shoupan-test-")));
const WS = path.join(TMP, "ws"), CFG = path.join(TMP, "cfg");
process.env.SHOUPAN_WORKSPACE = WS;
process.env.SHOUPAN_CONFIG_DIR = CFG; // 必须在 require server.js 之前

// ---------- 造工作区 ----------
const repo = path.join(WS, "apps", "relay");
const wt = path.join(WS, "apps", ".worktree-20261228");
const backup = path.join(WS, "apps", "relay-phase1-backup");
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const git = (cwd, args, env = {}) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe", env: { ...process.env, ...env } }).toString();

write(path.join(repo, ".gitignore"), "docs/*\n.env\n");
write(path.join(repo, "README.md"), "# relay\n");
write(path.join(repo, "app.js"), "const a = 1;\nconst b = 2;\nconsole.log(a + b);\n");
write(path.join(repo, "util.js"), "module.exports = 1;\n");
for (let i = 0; i < 12; i++) write(path.join(repo, "old", `f${i}.txt`), `old ${i}\n`);
git(repo, ["init"]); git(repo, ["add", "."]); git(repo, ["commit", "-m", "init"]);
git(repo, ["branch", "archive/snap"]);
git(repo, ["worktree", "add", "-b", "feature-x", wt]);
write(path.join(wt, "new.js"), "// 新功能\n");
git(wt, ["add", "."]); git(wt, ["commit", "-m", "worktree 新提交"], { GIT_COMMITTER_DATE: "2030-01-01T00:00:00", GIT_AUTHOR_DATE: "2030-01-01T00:00:00" });
fs.rmSync(path.join(repo, "old"), { recursive: true });
write(path.join(repo, "app.js"), "const a = 1;\nconst b = 3;\nconsole.log(a + b);\n");
write(path.join(repo, "util.js"), "module.exports = 2;\n");
write(path.join(repo, "added.js"), "// 新文件\n");
write(path.join(repo, "docs", "guide.md"), "# 管理员手册\n");
write(path.join(repo, ".env"), "SECRET=sk-test-123456\n");
write(path.join(backup, "index.html"), "<h1>backup</h1>\n");
write(path.join(backup, "app.js"), "const a = 1;\nconst b = 2;\nconsole.log(a + b);\n");
write(path.join(backup, ".env"), "SECRET=sk-test-backup\n");
write(path.join(WS, "; echo TCP_LISTENERS"), "");
write(path.join(WS, "old-backup.zip"), "x".repeat(120 * 1024));

const S = require("./server.js");

// ---------- HTTP 工具 ----------
let base;
function req(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request(base + url, { method, headers: { ...(method !== "GET" && { "Content-Type": "application/json" }), ...headers } }, (res) => {
      let text = ""; res.on("data", (c) => (text += c)); res.on("end", () => { let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, json, text }); });
    });
    r.on("error", reject); if (data) r.write(data); r.end();
  });
}
const enc = encodeURIComponent;

async function backendTests() {
  // 巡检
  const scan = (await req("GET", "/api/scan?refresh=1")).json;
  const relay = scan.projects.find((p) => p.rel === path.join("apps", "relay"));
  assert.ok(relay, "找到 relay 仓库");
  assert.deepStrictEqual(relay.bulkDeletions, [{ prefix: "old/", count: 12 }], "12 项删除被折叠");
  assert.deepStrictEqual(relay.modified.map((m) => m.file).sort(), ["app.js", "util.js"]);
  assert.deepStrictEqual(relay.untracked, ["added.js"]);
  assert.deepStrictEqual(relay.treasures.map((t) => t.file), ["docs/guide.md"]);
  assert.deepStrictEqual(relay.secrets, [".env"]);
  assert.ok(relay.newerWorktrees.some((w) => w.path.endsWith(".worktree-20261228")), "隐藏工作树更新");
  assert.ok(relay.unpushedBranches.some((b) => b.name === "archive/snap"));
  assert.strictEqual(relay.riskLevel, "danger");
  assert.ok(!scan.projects.some((p) => p.rel.includes(".worktree-")), "家族内工作树不单独成卡");
  assert.ok(scan.cloneGroups.some((g) => g.kind === "backup" && g.members.some((m) => m.name === "relay-phase1-backup")), "配对备份分身");
  assert.ok(scan.cloneGroups.some((g) => g.kind === "worktree"), "工作树家族");
  assert.ok(scan.anomalies.some((a) => a.type === "zero-byte-suspect" && a.rel === "; echo TCP_LISTENERS"));
  assert.ok(scan.anomalies.some((a) => a.type === "archive-backup" && a.rel === "old-backup.zip"));
  assert.ok(!JSON.stringify(scan).includes("sk-test"), "扫描结果不含密钥");

  // 分身对比
  const diff = (await req("GET", `/api/diff?dirA=${enc(repo)}&dirB=${enc(backup)}`)).json;
  assert.ok(diff.modified.some((m) => m.relPath === "app.js") && diff.modified.some((m) => m.relPath === ".env" && m.sensitive));
  assert.ok(diff.onlyInB.some((m) => m.relPath === "index.html") && diff.onlyInA.some((m) => m.relPath === "util.js"));
  const fd = (await req("GET", `/api/file-diff?dirA=${enc(repo)}&dirB=${enc(backup)}&file=app.js`)).json;
  assert.ok(fd.lines.some((l) => l.type === "del" && l.text === "const b = 3;") && fd.lines.some((l) => l.type === "add" && l.text === "const b = 2;"));
  const envDiff = await req("GET", `/api/file-diff?dirA=${enc(repo)}&dirB=${enc(backup)}&file=.env`);
  assert.ok(envDiff.json.sensitive && !envDiff.text.includes("sk-test"), ".env 被拦截");
  assert.strictEqual((await req("GET", `/api/file-diff?dirA=${enc(repo)}&dirB=${enc(backup)}&file=${enc("../../../etc/hosts")}`)).status, 400, "路径越界");

  // 单仓库文件
  const gd = (await req("GET", `/api/git-file-diff?repo=${enc(repo)}&file=app.js`)).json;
  assert.ok(gd.mode === "diff" && gd.lines.some((l) => l.type === "add" && l.text === "const b = 3;"));
  const gp = (await req("GET", `/api/git-file-diff?repo=${enc(repo)}&file=${enc("docs/guide.md")}`)).json;
  assert.ok(gp.mode === "preview" && gp.lines.some((l) => l.text === "# 管理员手册"));
  const ge = await req("GET", `/api/git-file-diff?repo=${enc(repo)}&file=.env`);
  assert.ok(ge.json.sensitive && !ge.text.includes("sk-test"));

  // 快照
  const snap = (await req("POST", "/api/snapshots", { projectPath: repo, note: "AI 动手前" })).json;
  assert.ok(snap.id && snap.fileCount > 0 && snap.note === "AI 动手前");
  const manifest = JSON.parse(fs.readFileSync(path.join(S.SNAPSHOT_DIR, snap.id + ".json"), "utf8"));
  assert.ok(manifest.files.some((f) => f.relPath === "docs/guide.md"), "快照含被忽略的文档");
  assert.ok(!manifest.files.some((f) => f.relPath === ".env"), "快照不含 .env");
  write(path.join(repo, "util.js"), "module.exports = 3;\n");
  write(path.join(repo, "new2.js"), "// 再加一个\n");
  fs.rmSync(path.join(repo, "added.js"));
  const sd = (await req("GET", `/api/snapshots/diff?id=${snap.id}`)).json;
  assert.deepStrictEqual([sd.modified, sd.added, sd.removed], [["util.js"], ["new2.js"], ["added.js"]]);
  const sf = (await req("GET", `/api/snapshots/diff?id=${snap.id}&file=util.js`)).json;
  assert.ok(sf.lines.some((l) => l.type === "del" && l.text === "module.exports = 2;"));
  assert.strictEqual((await req("GET", `/api/snapshots/file?id=${snap.id}&file=added.js`)).json.text, "// 新文件\n");
  assert.strictEqual((await req("GET", "/api/snapshots")).json.snapshots.length, 1);
  assert.strictEqual((await req("GET", "/api/snapshots/diff?id=..%2Fx")).status, 400);
  assert.strictEqual((await req("DELETE", `/api/snapshots?id=${snap.id}`)).status, 200);
  assert.strictEqual((await req("GET", "/api/snapshots")).json.snapshots.length, 0);
  assert.strictEqual(fs.readdirSync(S.BLOB_DIR).length, 0, "无引用的内容块被回收");

  // 设置：Key 只返回掩码，文件 0600
  const saved = (await req("POST", "/api/settings", { name: "测试上游", baseUrl: "http://127.0.0.1:1/v1", model: "m", apiKey: "sk-abcdefgh12345678" })).json.profiles;
  const mine = saved.find((p) => p.name === "测试上游");
  assert.ok(mine.hasKey && mine.maskedKey === "sk-••••5678" && !JSON.stringify(saved).includes("abcdefgh"));
  assert.strictEqual(fs.statSync(S.SETTINGS_FILE).mode & 0o777, 0o600);
  assert.strictEqual((await req("POST", "/api/settings", { name: "x", baseUrl: "ftp://a", model: "m" })).status, 400);
  // 编辑时留空 Key 不覆盖
  await req("POST", "/api/settings", { id: mine.id, name: "测试上游2", baseUrl: "http://127.0.0.1:1/v1", model: "m", apiKey: "" });
  assert.strictEqual(S.loadSettings().profiles[0].apiKey, "sk-abcdefgh12345678");

  // 流式听诊
  const probe = async (profileId, protocol) => (await req("POST", "/api/probe-stream", { profileId, protocol })).json.results;
  const mono = (r) => assert.ok(0 <= r.headersMs && r.headersMs <= r.firstEventMs && r.firstEventMs <= r.totalMs, `五段计时单调 ${JSON.stringify(r)}`);
  const [fast] = await probe("mock-fast", "responses");
  mono(fast); assert.ok(fast.hasUsage && fast.usage.output === 30 && fast.firstVisibleTextMs !== null && fast.previewText.includes("链路健康") && fast.diagnosis.level === "ok");
  const [slow] = await probe("mock-slow", "chat");
  mono(slow); assert.ok(slow.firstVisibleTextMs >= 500 && slow.firstReasoningMs < slow.firstVisibleTextMs && slow.diagnosis.notes.some((n) => n.includes("推理")));
  const [broken] = await probe("mock-broken", "responses");
  mono(broken); assert.ok(broken.sseParseErrors >= 1 && !broken.hasUsage && broken.emptyDeltaCount >= 1 && broken.diagnosis.level === "bad");
  const both = await probe("mock-fast", "both");
  assert.deepStrictEqual(both.map((r) => r.protocol), ["responses", "chat"]); assert.ok(both[1].hasUsage);
  const [refused] = await probe(mine.id, "responses");
  assert.ok(refused.status === null && refused.error && refused.diagnosis.level === "bad", "连不上的上游给出连接失败诊断");

  // 端口
  const rows = S.parseLsofOutput(
    "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnode 101 me 20u IPv4 0x1 0t0 TCP 127.0.0.1:4190 (LISTEN)\nnode 101 me 21u IPv6 0x2 0t0 TCP [::1]:4190 (LISTEN)\nControlCe 685 me 9u IPv4 0x3 0t0 TCP *:7000 (LISTEN)\nlanguage_ 900 me 7u IPv4 0x4 0t0 TCP 127.0.0.1:49546 (LISTEN)\n",
    "  101 01:02 node server.js\n  685 2-03:00:00 /System/Library/ControlCenter\n  900 10:00 /Applications/Antigravity.app/language_server\n",
    `p101\nfcwd\nn${repo}\np685\nfcwd\nn/\n`, WS);
  assert.strictEqual(rows.length, 3, "IPv4/IPv6 合并");
  assert.deepStrictEqual(rows.map((r) => [r.port, r.exposure, r.category]), [[4190, "local", "dev"], [7000, "all", "system"], [49546, "local", "ai"]]);
  assert.strictEqual(rows[0].project, "apps/relay");
  const ports = await req("GET", "/api/ports");
  assert.ok(ports.status === 200 && Array.isArray(ports.json.ports));

  // 安全边界
  assert.strictEqual((await req("POST", "/api/snapshots", { projectPath: repo }, { Origin: "https://evil.example" })).status, 403, "跨站 Origin");
  assert.strictEqual((await req("GET", "/api/scan", undefined, { Host: "evil.example:4190" })).status, 403, "DNS 重绑定 Host");
  assert.strictEqual((await req("POST", "/api/snapshots", undefined, { "Content-Type": "text/plain" })).status, 415);
  assert.strictEqual((await req("GET", `/api/diff?dirA=${enc("/etc")}&dirB=${enc(repo)}`)).status, 403, "工作区外目录");
  assert.strictEqual((await req("GET", "/")).status, 200);
  return scan;
}

// ---------- 前端（vm 无头） ----------
function loadApp(fetchImpl = () => Promise.reject(new Error("Failed to fetch"))) {
  const code = fs.readFileSync(path.join(__dirname, "app.js"), "utf8") + "\n;globalThis.__get = () => state;";
  const nodes = {}, listeners = {};
  const el = () => ({ innerHTML: "", value: "", dataset: {}, classList: { toggle() {} } });
  const ctx = {
    console, setTimeout, clearTimeout, fetch: fetchImpl, confirm: () => true,
    document: { querySelector: (s) => (nodes[s] ||= el()), querySelectorAll: () => [], addEventListener: (t, fn) => (listeners[t] ||= []).push(fn) },
  };
  vm.createContext(ctx); vm.runInContext(code, ctx);
  const click = async (dataset) => { listeners.click.forEach((fn) => fn({ target: { closest: (s) => (s === "[data-action]" ? { dataset } : null) } })); await tick(); };
  const input = (dataset, value) => listeners.input.forEach((fn) => fn({ target: { dataset, value } }));
  return { ctx, nodes, click, input, html: () => nodes["#app"].innerHTML, state: () => ctx.__get() };
}
const tick = () => new Promise((r) => setTimeout(r, 30));
const clean = (html, where) => assert.ok(!/NaN|undefined|\[object Object\]/.test(html), `${where} 不出现 NaN/undefined：${(html.match(/.{40}(NaN|undefined|\[object Object\]).{40}/) || [""])[0]}`);
const json = (data, status = 200) => Promise.resolve({ ok: status < 300, status, json: async () => data });

async function frontendTests(scan) {
  // 后端不通：每页都能渲染
  let app = loadApp(); await tick();
  assert.ok(app.html().includes("巡检失败"));
  for (const view of ["audit", "diff", "stream", "ports"]) { await app.click({ action: "nav", view }); clean(app.html(), `空态 ${view}`); }

  // 真实扫描数据
  const portsData = [{ port: 4190, pid: 1, process: "node", user: "me", addrs: ["127.0.0.1"], exposure: "local", etime: "01:00", command: "node server.js", cwd: "/x", category: "dev", project: "apps/relay" }];
  const routes = { "/api/scan": scan, "/api/settings": { profiles: [{ id: "mock-fast", name: "内置仿真 · 极速健康流", builtin: true }] }, "/api/snapshots": { snapshots: [] }, "/api/ports": { ports: portsData } };
  app = loadApp((url) => { const r = routes[url.split("?")[0]]; return r ? json(r) : json({ error: "无" }, 404); }); await tick();
  const relay = app.state().scan.projects.find((p) => p.name === "relay");
  assert.ok(app.html().includes("高危防丢项目") && app.html().includes("apps/relay"));
  await app.click({ action: "toggle", id: relay.id });
  assert.ok(app.html().includes("工作树家族") && app.html().includes("docs/guide.md") && app.html().includes("archive/snap"));
  clean(app.html(), "明细");
  for (const f of ["danger", "worktree", "plain", "all"]) { await app.click({ action: "filter", filter: f }); clean(app.html(), `筛选 ${f}`); }
  app.input({ bind: "query" }, "phase1"); assert.ok(app.nodes["#project-list"].innerHTML.includes("relay-phase1-backup") && !app.nodes["#project-list"].innerHTML.includes(">apps/relay<"));
  for (const view of ["diff", "stream", "ports", "audit"]) { await app.click({ action: "nav", view }); clean(app.html(), view); }
  await app.click({ action: "nav", view: "ports" }); assert.ok(app.html().includes("仅本机") && app.html().includes("apps/relay"));

  // 交接底单
  const md = app.ctx.buildHandoffMarkdown(relay);
  for (const s of [".worktree-20261228", "old/", "app.js", "added.js", "docs/guide.md", "archive/snap", "操作红线", ".env"]) assert.ok(md.includes(s), `底单含 ${s}`);
  assert.ok(!md.includes("sk-test") && !/undefined|NaN/.test(md));
  await app.click({ action: "nav", view: "audit" }); await app.click({ action: "handoff", id: relay.id });
  assert.ok(app.html().includes("AI 交接底单") && app.html().includes("操作红线"));
  await app.click({ action: "close-modal" }); assert.strictEqual(app.state().modal, null);
  const plain = app.state().scan.projects.find((p) => p.kind === "plain");
  assert.ok(app.ctx.buildHandoffMarkdown(plain).includes("没有 Git"));

  // 倍率红线
  const m = app.ctx.evaluateMarginRow(0.085, 0.075, 10, 2);
  assert.deepStrictEqual([m.ceiling, m.headroom, m.status], [0.0748, -0.0002, "blocked"]);
  assert.strictEqual(app.ctx.evaluateMarginRow(0.11, 0.09, 10, 2).status, "ok");
  assert.strictEqual(app.ctx.evaluateMarginRow(0.05, 0.06, 10, 2).status, "loss");
  assert.strictEqual(app.ctx.evaluateMarginRow("", 0.06, 10, 2).status, "invalid");
  await app.click({ action: "nav", view: "stream" });
  assert.ok(app.html().includes("触发利润控制拒选（超上限 0.0002"));
  app.input({ mrow: "1", mfield: "customer" }, "abc"); assert.ok(app.nodes["#mres-1"].innerHTML.includes("请填写有效倍率"));
  clean(app.nodes["#mres-1"].innerHTML, "无效倍率");

  // XSS：所有动态文本都被转义
  const X = "<script>alert(1)</script><img onerror=alert(1)>";
  const s = app.state();
  const evil = { ...relay, id: "evil", name: X, rel: X, branch: X, modified: [{ xy: "M", file: X }], untracked: [X], treasures: [{ file: X, size: 1, mtime: 1 }], riskReasons: [X] };
  s.scan = { ...s.scan, projects: [evil], cloneGroups: [{ id: "g", kind: "backup", label: X, members: [{ path: X, name: X }, { path: X, name: X }] }] };
  s.expanded.evil = true; s.view = "audit"; s.ports = [{ ...portsData[0], process: X, command: X, project: X }]; s.portFilter = "all";
  s.probeResults = [{ protocol: "chat", model: X, status: 200, previewText: X, error: X, firstParseError: X, eventCount: 1, emptyDeltaCount: 0, sseParseErrors: 0, hasUsage: false, diagnosis: { level: "ok", notes: [X] }, headersMs: 1, firstEventMs: 2, totalMs: 3 }];
  s.modal = { title: X, lines: [{ type: "add", text: X, lineB: 1 }] };
  for (const view of ["audit", "diff", "stream", "ports"]) {
    s.view = view; app.ctx.render();
    assert.ok(!app.html().includes("<script>alert") && !app.html().includes("<img onerror"), `${view} 已转义`);
    clean(app.html(), `XSS ${view}`);
  }
}

(async () => {
  await new Promise((r) => S.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${S.server.address().port}`;
  try {
    const scan = await backendTests();
    await frontendTests(scan);
    console.log("ALL TESTS PASSED");
  } finally {
    S.server.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
