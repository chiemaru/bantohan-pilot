// 見る役(eye-rules.cjs・eye.cjs)。相手は全部作りもの。公開の記録に中身が出ないことも、通しで確かめる
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const E = require("../eye-rules.cjs");
const Eye = require("../eye.cjs");

const NOW = Date.parse("2027-01-15T03:00:00Z");
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const MAIN = "c".repeat(40);
const H = "a".repeat(40);
const H2 = "b".repeat(40);
const N = 7391; // 公開の記録に出たら分かる、めずらしい番号
const logins = { codex: "chatgpt-codex-connector[bot]", dots: "chiemaru-bantohan", owner: "shin-arita" };
const LOGIN = "eye[bot]";

const run = (title, min, over = {}) => ({ id: Math.floor(min * 1000) + title.length, display_title: title, status: "completed", conclusion: "success", event: "workflow_dispatch", head_sha: MAIN, created_at: ago(min), updated_at: ago(min - 1), ...over });
const record = (kind, st) => ({ id: 1, user: { login: "github-actions[bot]" }, body: `<!-- ${E.KINDS[kind].mark}:v1 ${JSON.stringify({ phase_head: H, handled: [], ...st })} -->`, created_at: ago(5000), updated_at: ago(1) });
const says = (login, body, min) => ({ id: 50, user: { login }, body, created_at: ago(min), updated_at: ago(min) });

// ---------- 止まり方(3章の表) ----------

function look(kind, st, { runs = {}, comments = [], reviews = [], head = H, pr = {} } = {}) {
  const K = E.KINDS[kind];
  const name = K.gate.replace(".yml", "");
  const all = { [K.gate]: [run(`${name} PR#${N}`, 200)], [K.claude]: [], ...runs };
  return E.prStall(kind, { pr: { number: N, head: { sha: head }, created_at: ago(300), updated_at: ago(30), ...pr }, comments: [...(st ? [record(kind, st)] : []), ...comments], reviews, runs: all, logins, now: NOW });
}
const gate = (min, over) => ({ "design-gate.yml": [run(`design-gate PR#${N}`, min, over)] });
const codex = { phase: "codex", phase_at: ago(40), codex_requested_for: H, codex_requested_at: ago(40) };
const fix = (min) => ({ phase: "codex", phase_at: ago(200), fix: { mode: "fix", from_head: H, at: ago(min) } });

test("出来事の取りこぼし: 15分たっても判定が動いていなければ止まり", () => {
  const review = (min) => ({ reviews: [{ user: { login: logins.codex }, submitted_at: ago(min) }] });
  assert.equal(look("design", codex, review(16)).what, "出来事が判定に届いていない");
  assert.equal(look("design", codex, review(14)), null);
  assert.equal(look("design", codex, { ...review(16), runs: gate(15.9) }), null, "判定が動いた");
  assert.equal(look("design", codex, { ...review(16), runs: { "design-gate.yml": [run("design-gate PR#all", 10)] } }), null, "まとめて見る判定");
  assert.ok(look("design", codex, { ...review(16), runs: gate(15.9, { conclusion: "failure" }) }), "判定が失敗した");
  assert.ok(look("design", codex, { ...review(16), runs: { "design-gate.yml": [run(`design-gate PR#${N}1`, 10)] } }), "別の PR の判定");
  assert.ok(look("design", codex, { comments: [says(logins.dots, "判定: 合格", 20)] }));
  assert.equal(look("design", codex, { comments: [says("someone", "x", 20)] }), null, "ほかの人のコメント");
  assert.ok(look("design", codex, { head: H2, pr: { updated_at: ago(20) } }), "新しい版");
  assert.ok(look("card", { phase: "checks", phase_at: ago(38), ci_requested_for: H, ci_requested_at: ago(38) }, { runs: { "test.yml": [run("test", 30, { head_sha: H })] } }), "テストの終わり");
  assert.ok(look("design", null, { pr: { created_at: ago(16) } }), "一度も判定されていない");
  assert.equal(look("design", null, { pr: { created_at: ago(14) } }), null, "開いたばかり");
});

test("判定をわざと起こさない合図は、取りこぼしに数えない", () => {
  const state = (code, security) => `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${H}","status":"${code}"},"security_review":{"status":${JSON.stringify(security)}}} -->`;
  const comment = (login, body) => look("design", codex, { comments: [says(login, body, 20)] });
  assert.equal(comment(logins.dots, "@codex review\n\nこれは設計書です"), null, "Codex への頼み");
  assert.equal(comment(logins.codex, state("running", null)), null, "Codex のレビュー中");
  assert.ok(comment(logins.codex, state("completed", null)), "Codex のレビューが終わった");
  assert.ok(comment(logins.codex, state("completed", "running")), "コードのレビューは終わり、別のレビューが途中");
  assert.ok(comment(logins.codex, state("failed", "running")), "コードのレビューは失敗、別のレビューが途中");
  assert.ok(comment(logins.owner, 'なぜ "status":"running" のまま?'), "有田さんが同じ文字を書いた");
  assert.equal(look("design", codex, { reviews: [{ user: { login: logins.owner }, submitted_at: ago(20) }] }), null, "判定が読まない、有田さんのレビュー");
});

test("判定の順番待ち: 20分を過ぎたら止まり。ただし今は起こせない", () => {
  const s = look("design", codex, { runs: gate(21, { status: "queued", conclusion: null }) });
  assert.equal(s.what, "判定が順番待ちのまま");
  assert.equal(s.blocked, true);
  assert.equal(look("design", codex, { runs: gate(19, { status: "queued", conclusion: null }) }), null);
});

test("待ちすぎ: 判定が持つ上限を10分過ぎたら止まり", () => {
  const cases = [
    ["design", (m) => ({ ...codex, codex_requested_at: ago(m) }), 55],
    ["design", (m) => fix(m), 100],
    ["design", (m) => ({ phase: "codex", phase_at: ago(200), triage: { at: ago(m) } }), 40],
    ["design", (m) => ({ phase: "direction", phase_at: ago(m) }), 130],
    ["design", (m) => ({ phase: "final", phase_at: ago(m) }), 130],
    ["design", (m) => ({ phase: "rethink", phase_at: ago(m) }), 130],
    ["card", (m) => ({ phase: "checks", phase_at: ago(200), ci_requested_for: H, ci_requested_at: ago(m) }), 40],
    ["card", (m) => ({ ...codex, codex_requested_at: ago(m) }), 55],
  ];
  for (const [kind, st, limit] of cases) {
    const quiet = { runs: { [E.KINDS[kind].gate]: [run(`x PR#${N}`, 0.5)] }, pr: { updated_at: ago(300) } };
    assert.equal(look(kind, st(limit - 1), quiet), null, `${kind} ${limit} 前`);
    assert.ok(look(kind, st(limit + 1), quiet), `${kind} ${limit} 後`);
  }
  const limited = { comments: [says(logins.codex, "You have reached your Codex usage limits", 58)], runs: gate(57) };
  assert.equal(look("design", { ...codex, codex_requested_at: ago(60) }, limited), null, "利用枠の上限なら110分待つ");
  assert.equal(look("design", { ...codex, codex_requested_at: ago(90), codex_late_notified: true }), null, "判定が知らせ済み");
  assert.equal(look("design", { phase: "final", phase_at: ago(500), dots_late_notified: true }), null, "Dots の代役はしない");
});

test("落ちた Claude: 終わって15分たっても、その後の判定が無ければ止まり", () => {
  const failed = (min, over) => ({ "design-claude.yml": [run(`design-claude fix PR#${N} ${H}`, min + 1, { conclusion: "failure", updated_at: ago(min), ...over })] });
  const s = look("design", fix(30), { runs: failed(16) });
  assert.equal(s.what, "Claude の処理が落ちた");
  assert.equal(s.claude, true);
  assert.equal(look("design", fix(30), { runs: failed(14) }), null);
  assert.ok(look("design", fix(30), { runs: { ...failed(16), ...gate(16.1) } }), "自分で起こした判定は、終わる前なので数えない");
  assert.equal(look("design", fix(30), { runs: { ...failed(16), ...gate(15) } }), null, "終わった後に判定が動いた");
  assert.equal(look("design", fix(30), { runs: failed(16, { status: "in_progress", conclusion: null }) }), null, "動いている");
  assert.equal(look("design", { phase: "shin", phase_at: ago(20), failed_fix: {} }).claude, true);
});

test("有田さんの番は起こさない。命令が拾われていない・合格の後の新しい版だけ起こす", () => {
  for (const [kind, phase] of [["design", "passed"], ["design", "shin"], ["card", "verify"], ["card", "shin"], ["card", "merged"]]) {
    assert.equal(look(kind, { phase, phase_at: ago(900) }, { comments: [says(logins.owner, "見ました", 500), says(logins.codex, "x", 400)] }), null, `${kind} ${phase}`);
  }
  const cmd = says(logins.owner, "/design fix こうして", 20);
  assert.ok(look("design", { phase: "shin", phase_at: ago(900) }, { comments: [cmd] }));
  assert.equal(look("design", { phase: "shin", phase_at: ago(900), handled: [50] }, { comments: [cmd] }), null);
  assert.ok(look("design", { phase: "passed", phase_at: ago(900) }, { head: H2 }));
  assert.equal(look("design", { phase: "shin", phase_at: ago(900) }, { head: H2 }), null);
});

test("処理が動いていれば、起こせない印を付ける", () => {
  const runs = { "design-triage.yml": [run(`design-triage PR#${N}`, 60, { status: "in_progress", conclusion: null })] };
  assert.equal(look("design", { ...codex, codex_requested_at: ago(70) }, { runs }).blocked, true);
});

test("main の確かめ・始まっていないチケット", () => {
  const g = (runs, since) => E.guardStall({ main: MAIN, runs: { "main-guard.yml": runs }, since, now: NOW });
  assert.ok(g([], NOW - 16 * E.MIN));
  assert.equal(g([], NOW - 14 * E.MIN), null);
  assert.equal(g([run("g", 10)], NOW - 60 * E.MIN), null);
  assert.ok(g([run("g", 10, { conclusion: "failure" })], NOW - 60 * E.MIN));
  assert.ok(g([run("g", 10, { head_sha: H })], NOW - 60 * E.MIN), "前の main の確かめ");
  const t = (over) => E.ticketStall({ ticket: { id: "x", late: false }, open: 0, merged: false, runs: {}, now: NOW, ...over });
  assert.ok(t());
  for (const over of [{ ticket: { id: "" } }, { open: 1 }, { merged: true }, { runs: { "bantohan-claude.yml": [run("i", 5, { status: "queued" })] } }]) assert.equal(t(over), null);
});

// ---------- 起こすか・知らせるか ----------

const S = (over = {}) => ({ key: "k", what: "w", due: NOW - 5 * E.MIN, blocked: false, ...over });
const wakeAt = (min, key = "k") => ({ type: E.WAKE, at: NOW - min * E.MIN, minutes: 46, keys: [E.hash(key)] });
const noted = (key) => ({ type: E.NOTE, at: NOW - 50 * E.MIN, minutes: 0, keys: [E.hash(key)] });
const plan = (over = {}) => E.plan({ kind: "design", stalls: [S()], marks: [], total: 0, reply: { state: null, paused: [] }, budget: () => ({ ok: true }), now: NOW, ...over });
const brief = (p) => [p.wake.length, p.tell.map((t) => t.key.split(":")[0])];

test("同じ止まりは2回まで起こし、解けなければ1回だけ知らせる", () => {
  assert.deepEqual(brief(plan()), [1, []]);
  assert.deepEqual(brief(plan({ marks: [wakeAt(20)] })), [0, []], "結果を待つ");
  assert.deepEqual(brief(plan({ marks: [wakeAt(60)] })), [1, []]);
  assert.deepEqual(brief(plan({ marks: [wakeAt(120), wakeAt(60)] })), [0, ["gaveup"]]);
  assert.deepEqual(brief(plan({ marks: [wakeAt(120), wakeAt(60), noted("gaveup:k")] })), [0, []]);
  assert.deepEqual(brief(plan({ marks: [wakeAt(120, "別"), wakeAt(60, "別")] })), [1, []]);
});

test("起こせないものは、上限から90分で1回だけ知らせる", () => {
  const stuck = (min) => [S({ blocked: true, due: NOW - min * E.MIN })];
  assert.deepEqual(brief(plan({ stalls: stuck(89) })), [0, []]);
  assert.deepEqual(brief(plan({ stalls: stuck(91) })), [0, ["late"]]);
  assert.deepEqual(brief(plan({ stalls: stuck(91), marks: [noted("late:k")] })), [0, []]);
});

test("回数と分数の上限を超えない。達したら起こさずに知らせる", () => {
  const day = [1, 2, 3, 4].map((h) => wakeAt(h * 60 + 30, `x${h}`));
  assert.deepEqual(brief(plan({ marks: day })), [0, ["cap"]]);
  assert.deepEqual(brief(plan({ marks: day.slice(1) })), [1, []]);
  assert.deepEqual(brief(plan({ total: 80 })), [0, ["cap"]]);
  assert.deepEqual(brief(plan({ total: 79 })), [1, []]);
  assert.deepEqual(brief(plan({ budget: () => ({ ok: false, why: "x" }) })), [0, ["cap"]]);
  assert.deepEqual(brief(plan({ budget: () => ({ ok: false, why: "x" }), stalls: [S({ due: NOW - 91 * E.MIN })] })), [0, ["cap", "late"]]);
});

test("停止中は1日1回だけで、失敗に数えない。枠切れは1回知らせて1日1回", () => {
  const at = (min) => NOW - min * E.MIN;
  assert.deepEqual(brief(plan({ marks: [wakeAt(600)], reply: { state: "paused", paused: [at(600)] } })), [0, []]);
  const two = [wakeAt(3000), wakeAt(1500)];
  assert.deepEqual(brief(plan({ marks: two, reply: { state: "paused", paused: [at(3000), at(1500)] } })), [1, []]);
  assert.deepEqual(brief(plan({ marks: two, reply: { state: "ok", paused: [at(3000), at(1500)] } })), [1, []], "再開の後");
  assert.deepEqual(brief(plan({ marks: [wakeAt(600)], reply: { state: "unstarted", paused: [] } })), [0, ["unstarted"]]);
});

test("予約: 別枠の残りに入るときだけ始め、確かめられるまで予約を解かない", () => {
  const b = (minutes, marks = [], cap = 240) => E.budget({ cap, marks })(minutes).ok;
  const { design, card } = E.KINDS;
  assert.ok(card.reserve.wake + card.reserve.claude === 186 && design.reserve.wake + design.reserve.claude === 114);
  assert.equal(b(240), true);
  assert.equal(b(241), false);
  assert.equal(b(186, [{ minutes: 53, actual: null }]), true);
  assert.equal(b(186, [{ minutes: 55, actual: null }]), false);
  assert.equal(b(186, [{ minutes: 186, actual: 5 }]), true);
  assert.equal(b(36, [{ minutes: 36, actual: 210 }]), false, "予約より長くかかった");
  for (const cap of [NaN, 0, 241]) assert.equal(b(1, [], cap), false, `上限 ${cap}`);
  assert.equal(E.billed([{ started_at: ago(5), completed_at: ago(3.5) }, { started_at: ago(5), completed_at: ago(4.9) }, { conclusion: "skipped", started_at: ago(5), completed_at: ago(5) }]), 3);
});

test("共有の予算: 通常の分・余裕・実行中・予約を足して、使える全体に収まるときだけ始める", () => {
  // NOW は 1/15 03:00Z。月末まで 16.875日 → 定期の分 237 + 余裕 333 = 570
  const s = (over = {}, minutes = 36) => E.shared({ total: 4660, used: 0, running: 0, marks: [], now: NOW, ...over })(minutes).ok;
  assert.equal(s({ used: 4660 - 570 - 36 }), true);
  assert.equal(s({ used: 4660 - 570 - 35 }), false);
  assert.equal(s({ used: 4000, running: 54 }), true);
  assert.equal(s({ used: 4000, running: 55 }), false);
  assert.equal(s({ used: 4000, marks: [{ minutes: 55, actual: null }] }), false);
  assert.equal(s({ used: 4000, marks: [{ minutes: 55, actual: 3 }] }), true, "確かめた分は used に入っている");
  assert.equal(E.shared({ total: 4660, used: 3900, running: 0, marks: [], now: Date.UTC(2027, 0, 1) })(36).ok, false, "月初は、月末までの434分を先に確保する");
  for (const over of [{ total: NaN }, { total: 0 }, { used: NaN }, { running: NaN }]) assert.equal(s(over), false);
  assert.equal(E.limitOf("card", { path: ".github/workflows/bantohan-claude.yml" }), 68);
  assert.equal(E.limitOf("card", { path: ".github/workflows/new.yml" }), 360);
});

test("模擬: 1か月ずっと止まり続けても、回数と分数の上限を超えない", () => {
  const marks = { design: [], card: [] };
  const start = Date.UTC(2027, 0, 1);
  let told = 0;
  for (let t = start; t < Date.UTC(2027, 1, 1); t += E.HOUR) {
    for (const kind of ["design", "card"]) {
      const all = [...marks.design, ...marks.card];
      // 実際の分数は予約の8割かかったことにする
      const cost = all.map((m) => ({ minutes: m.minutes, actual: t - m.at < E.SETTLE ? null : Math.ceil(m.minutes * 0.8) }));
      const budget = E.budget({ cap: 240, marks: cost });
      const p = E.plan({ kind, stalls: [S({ key: `${t}`, due: t, claude: t % 5 === 0 })], marks: marks[kind].filter((m) => m.type), total: all.length, reply: { state: "ok", paused: [] }, budget, now: t });
      if (p.wake.length) marks[kind].push({ type: E.WAKE, at: t, minutes: p.minutes, keys: [E.hash(`${t}`)] });
      told += p.tell.length;
    }
  }
  const all = [...marks.design, ...marks.card];
  assert.ok(all.length > 0 && all.length <= 80);
  assert.ok(all.reduce((s, m) => s + Math.ceil(m.minutes * 0.8), 0) <= 240);
  assert.ok(told > 0);
});

test("記録: 140文字に収まり、読み戻せる。ほかの名義・形の違うものは使わない", () => {
  const text = E.describe(9999, Array.from({ length: 10 }, (_, i) => `${N}:${H}:${i}`));
  assert.ok(text.length <= 140);
  const s = { creator: { login: LOGIN }, context: E.WAKE, description: text, created_at: ago(5) };
  assert.equal(E.parseMark(s, LOGIN).keys.length, 10);
  assert.equal(E.parseMark({ ...s, creator: { login: "x" } }, LOGIN), null);
  assert.equal(E.parseMark({ ...s, description: "x" }, LOGIN), null);
});

// ---------- 通し。公開の記録に出たものを全部集める ----------

const SECRET = ["ヒミツの題名", "TEST-9731", String(N), "ヒミツの本文", "ヒミツの返事", "secret-card-repo", H, MAIN, "ghs_SECRETTOKEN", "hooks.example", "jira-secret"];

async function world(over = {}, env = {}) {
  const w = { stalled: true, stop: false, statuses: { design: [], card: [] }, posted: [], slack: [], pub: [], runs: {}, failPath: null, slackOk: true, prev: [], moved: false, repos: ["bantohan-design", "secret-card-repo"], failed: false, month: () => [], daily: 10, ...over };
  const pr = { number: N, title: "ヒミツの題名", body: "ヒミツの本文", html_url: `https://github.com/o/bantohan-design/pull/${N}`, draft: false, created_at: ago(300), updated_at: ago(300), base: { ref: "main" }, head: { sha: H, ref: "design/x", repo: { full_name: "o/bantohan-design" } } };
  let mains = 0;
  // 終わった日(1/1〜1/14)の消費の記録。daily が関数なら日ごとに決める(null は記録なし)
  for (const kind of ["design", "card"]) for (let d = 1; d <= 14; d++) {
    const day = `2027-01-${String(d).padStart(2, "0")}`;
    const m = typeof w.daily === "function" ? w.daily(kind, day) : w.daily;
    if (m !== null) w.statuses[kind].push({ creator: { login: LOGIN }, context: E.DAYS, description: `d1 ${day} ${m}`, created_at: ago(10) });
  }
  const api = (method, url, body) => {
    const p = url.replace("https://api.github.com", "");
    if (w.failPath?.test(p)) return new Response(JSON.stringify({ message: `ヒミツの返事 ${N}` }), { status: 502 });
    if (p.startsWith("/installation/repositories")) return Response.json({ repositories: w.repos.map((name) => ({ name, full_name: `o/${name}` })) });
    const kind = p.startsWith("/repos/o/bantohan-design/") ? "design" : "card";
    if (method === "POST") {
      const s = { creator: { login: LOGIN }, created_at: new Date(NOW).toISOString(), ...JSON.parse(body) };
      w.posted.push([kind, s.context]);
      w.statuses[kind].push(s);
      return Response.json(s);
    }
    if (p.includes("/commits/main/status")) return Response.json({ sha: w.moved && ++mains > 2 ? H2 : MAIN });
    if (p.includes("/statuses")) return Response.json(w.statuses[kind]);
    if (p.includes("labels=main-guard:stopped")) return Response.json(w.stop ? [{}] : []);
    if (p.includes("labels=bantohan:merged")) return Response.json([]);
    if (p.includes("/pulls?state=open")) return Response.json(kind === "design" && !w.noPr ? [pr] : []);
    if (p.includes("/pulls?state=closed")) return Response.json([]);
    if (p.includes("/reviews")) return Response.json([]);
    if (p.includes("/comments")) return Response.json([record("design", { ...codex, phase_at: ago(w.stalled ? 70 : 10), codex_requested_at: ago(w.stalled ? 70 : 10) })]);
    if (p.includes("/jobs")) return Response.json({ jobs: w.jobs ?? [{ conclusion: "success", steps: [{}], started_at: ago(50), completed_at: ago(49.5) }] });
    if (p.includes("/actions/runs?created=")) return Response.json({ workflow_runs: w.month(kind, p.match(/created=([^&]+)/)[1]) });
    const file = p.match(/workflows\/([^/]+)\/runs/)?.[1];
    if (file) return Response.json({ workflow_runs: w.runs[file] ?? (file === "main-guard.yml" ? [run("main-guard schedule", 100, { event: "schedule" })] : []) });
    throw new Error(`知らない住所 ${p}`);
  };
  const real = { fetch: globalThis.fetch, log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith("https://hooks.example")) {
      w.slack.push(JSON.parse(init.body).text);
      return new Response("", { status: w.slackOk ? 200 : 404 });
    }
    return api(init.method ?? "GET", String(url), init.body);
  };
  const say = (...a) => w.pub.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  for (const k of ["log", "error", "warn", "info", "debug"]) console[k] = say;
  const core = { info: say, notice: say, warning: say, error: say, debug: say, setOutput: say, setFailed: (m) => { w.failed = true; say(m); } };
  const issues = [];
  const github = {
    paginate: async (f, a) => (await f(a)).data,
    rest: {
      actions: { listWorkflowRuns: async () => ({ data: { workflow_runs: w.prev } }) },
      issues: {
        listForRepo: async () => ({ data: issues }),
        create: async (a) => { say(a.title, a.body); const i = { number: issues.length + 1, title: a.title, user: { login: "github-actions[bot]" } }; issues.push(i); return { data: i }; },
        createComment: async (a) => say(a.body),
        update: async () => {},
      },
    },
  };
  w.go = async () => {
    try {
      await Eye.run({ github, context: { repo: { owner: "o", repo: "pub" }, runId: 1 }, core, now: NOW, env: { BANTOHAN_EYE: "on", BANTOHAN_EYE_LOGIN: LOGIN, BANTOHAN_EYE_MINUTES: "240", BANTOHAN_EYE_TOTAL: "4660", EYE_TOKEN: "ghs_SECRETTOKEN", TICKET_RESULT: "success", SLACK_WEBHOOK_URL: "https://hooks.example/x", ...env } });
    } finally {
      globalThis.fetch = real.fetch;
      for (const k of ["log", "error", "warn", "info", "debug"]) console[k] = real[k];
    }
    const text = w.pub.join("\n");
    for (const s of SECRET) assert.ok(!text.includes(s), `公開の記録に「${s}」が出ている: ${text}`);
    return w;
  };
  return w.go();
}

test("通し: 止まっていれば印を1つだけ付ける。公開の記録は件数だけ", async () => {
  const w = await world();
  assert.deepEqual(w.posted, [["design", E.WAKE]]);
  assert.deepEqual(w.pub, ["起こした件数: 1"]);
  assert.deepEqual(w.slack, []);
  assert.equal(w.failed, false);
});

test("通し: 起こさない場合", async () => {
  const none = { 止まっていない: [{ stalled: false }], 停止のIssue: [{ stop: true }], 無効: [{}, { BANTOHAN_EYE: "" }], 停止中: [{}, { BANTOHAN_PAUSED: "true" }], カードだけの試験: [{}, { BANTOHAN_EYE: "card" }], 確かめの間にmainが動いた: [{ moved: true }] };
  for (const [name, [over, env]] of Object.entries(none)) {
    const w = await world(over, env);
    assert.deepEqual(w.posted, [], name);
    assert.deepEqual(w.slack, [], name);
  }
});

test("通し: 読めないとき・App の範囲が違うときは起こさず、記録には決まった文だけ", async () => {
  for (const over of [{ failPath: /installation/ }, { failPath: /comments/ }, { failPath: /\/statuses/ }, { failPath: /jobs/, statuses: { design: [{ creator: { login: LOGIN }, context: E.WAKE, created_at: ago(240), description: E.describe(36, ["前の止まり"]) }], card: [] }, month: (kind, range) => (range.includes("..") ? [{ id: 1, status: "completed", conclusion: "success" }] : []) }, { repos: ["bantohan-design"] }, { repos: ["bantohan-design", "a", "b"] }]) {
    const w = await world(over);
    assert.deepEqual(w.posted.filter(([, c]) => c === E.WAKE), []);
    assert.equal(w.failed, true);
    assert.deepEqual(w.pub, ["起こした件数: 0", "状態を読めないところがあった"]);
  }
});

test("通し: 3回続けて読めなければ、1回だけ知らせる", async () => {
  const bad = { id: 9, conclusion: "failure" };
  const good = { id: 8, conclusion: "success" };
  const count = async (prev) => (await world({ failPath: /installation/, prev })).slack.length;
  assert.deepEqual([await count([bad, good]), await count([bad, bad, good]), await count([bad, bad, bad, good])], [0, 1, 0]);
});

test("通し: 解けなければ、中身は Slack だけに書き、1回だけ知らせる", async () => {
  const key = `${N}:${H}:codex`;
  const wake = (min) => ({ creator: { login: LOGIN }, context: E.WAKE, created_at: ago(min), description: E.describe(46, [key]) });
  const w = await world({ statuses: { design: [wake(40), wake(60)], card: [] } });
  assert.deepEqual(w.posted, [["design", E.NOTE]]);
  assert.equal(w.slack.length, 1);
  assert.ok(w.slack[0].includes(`/pull/${N}`) && w.slack[0].includes("【有田さんの番】"));
  const again = await world({ statuses: w.statuses });
  assert.deepEqual([again.posted, again.slack], [[], []]);
  // Slack に送れないときの公開の Issue にも、中身は出ない
  const lost = await world({ slackOk: false, statuses: { design: [wake(40), wake(60)], card: [] } });
  assert.ok(lost.pub.some((t) => t.includes("「非公開の作業」の知らせ: 届いていません")));
});

test("通し: 月の上限の分数が決まっていなければ、起こさずに知らせる", async () => {
  const w = await world({}, { BANTOHAN_EYE_MINUTES: "" });
  assert.deepEqual(w.posted, [["design", E.NOTE]]);
  assert.match(w.slack[0], /上限の分数が決まっていない/);
});

test("通し: 別枠が十分でも、共有の予算に収まらない・読めないときは、起こさずに知らせる", async () => {
  const busy = { daily: 160 };
  const today = { daily: 0, month: (kind, day) => (day === "2027-01-15" ? Array.from({ length: 20 }, (_, i) => ({ id: i + 1, status: "completed", conclusion: "success" })) : []), jobs: [{ conclusion: "success", steps: [{}], started_at: ago(200), completed_at: ago(90) }] };
  // 1/5 の実行を、記録した後の 1/14 にやり直した。1/6 の朝のうちのやり直しは、記録に入っている
  const attempt = (id, at, over = {}) => ({ id, status: "completed", conclusion: "success", run_attempt: 2, run_started_at: at, path: "x/new.yml", ...over });
  const rerun = { daily: 0, jobs: today.jobs, month: (kind, day) => (day === "2027-01-05" && kind === "card" ? [...Array.from({ length: 40 }, (_, i) => attempt(i + 1, "2027-01-14T00:00:00Z")), attempt(99, "2027-01-06T01:00:00Z"), attempt(98, "2027-01-14T00:00:00Z", { status: "in_progress", conclusion: null })] : []) };
  const retry = { daily: 0, jobs: today.jobs, month: (kind, day) => (day === "2027-01-15" ? Array.from({ length: 20 }, (_, i) => attempt(i + 1, "2027-01-15T02:00:00Z", { status: "in_progress", conclusion: null })) : []) };
  const last = { daily: 0, jobs: today.jobs, month: (kind, day) => (day === "2026-12-31" && kind === "card" ? [...Array.from({ length: 40 }, (_, i) => attempt(i + 1, "2027-01-02T00:00:00Z")), attempt(98, "2026-12-31T23:00:00Z"), attempt(99, "2026-12-31T23:50:00Z", { run_attempt: 1, status: "in_progress", conclusion: null })] : []) };
  const queue = { month: (kind, day) => (day === "2027-01-15" ? Array.from({ length: 12 }, () => ({ id: 1, status: "queued", conclusion: null, path: "x/new.yml" })) : []) };
  for (const [over, env, why] of [
    [busy, {}, /使った分 4480分/],
    [today, {}, /使った分 4400分/],
    [retry, {}, /使った分 4400分、実行中の上限 14400分/],
    [last, {}, /使った分 4400分、実行中の上限 360分/],
    [rerun, {}, /使った分 4510分、実行中の上限 360分/],
    [{ daily: (kind, day) => (kind === "card" && day === "2027-01-03" ? null : 10) }, {}, /今月の消費を確かめられない/],
    [queue, {}, /実行中の上限 8640分/],
    [{ failPath: /actions\/runs\?created/ }, {}, /今月の消費を確かめられない/],
    [{}, { BANTOHAN_EYE_TOTAL: "" }, /使える全体の分数が決まっていない/],
  ]) {
    const w = await world(over, env);
    assert.deepEqual(w.posted.filter(([, c]) => c !== E.DAYS), [["design", E.NOTE]]);
    assert.match(w.slack[0], why);
  }
});

test("通し: 終わった日の消費を、1回に1日分だけ記録する。ほかの名義の記録は使わない", async () => {
  const month = (kind, day) => (day === "2027-01-05" ? [{ id: 1, status: "completed", conclusion: "success" }, { id: 2, status: "completed", conclusion: "skipped" }, { id: 3, status: "completed", conclusion: "failure" }] : []);
  const daily = (kind, day) => (kind === "design" && day >= "2027-01-05" ? null : 10);
  const w = await world({ stalled: false, daily, month });
  assert.deepEqual(w.posted, [["design", E.DAYS]]);
  assert.equal(w.statuses.design.at(-1).description, "d1 2027-01-05 2");
  assert.equal(w.failed, false);
  const active = await world({ stalled: false, daily, month: () => [{ id: 1, status: "in_progress", conclusion: null, path: "x/design-gate.yml" }] });
  assert.deepEqual(active.posted, [], "動いているものがある日は、まだ記録しない");
  const s = { creator: { login: LOGIN }, context: E.DAYS, description: "d1 2027-01-05 2" };
  assert.deepEqual(E.parseDay(s, LOGIN), { day: "2027-01-05", minutes: 2 });
  assert.equal(E.parseDay({ ...s, creator: { login: "x" } }, LOGIN), null);
  assert.equal(E.parseDay({ ...s, context: E.WAKE }, LOGIN), null);
});

test("通し: 起こした後の3時間の消費は、どのワークフローの分も数える", async () => {
  const old = { creator: { login: LOGIN }, context: E.WAKE, created_at: ago(600), description: E.describe(36, ["前の止まり"]) };
  const after = (path) => ({ id: path.length, status: "completed", conclusion: "success", event: "workflow_dispatch", path, created_at: ago(590) });
  const month = (kind, range) => (range.includes("..") && kind === "card" ? [after("x/bantohan-check.yml"), after("x/new-one.yml"), { ...after("x/schedule-run.yml"), event: "schedule" }] : []);
  const w = await world({ daily: 0, month, statuses: { design: [], card: [old] }, jobs: [{ conclusion: "success", steps: [{}], started_at: ago(590), completed_at: ago(485) }] });
  assert.deepEqual(w.posted, [["design", E.NOTE]]);
  assert.match(w.slack[0], /使った分と予約 210分/); // 105分ずつ2つ。定期実行は入れない
});

test("通し: チケットは、元に戻せない印だけで扱う", async () => {
  const w = await world({ noPr: true }, { TICKET_ID: "0123456789abcdef", TICKET_LATE: "false" });
  assert.deepEqual(w.posted, [["card", E.WAKE]]);
  const bad = await world({ noPr: true }, { TICKET_RESULT: "failure" });
  assert.equal(bad.failed, true);
});

test("Jira: 15分以上のチケットだけを、キーを出さずに渡す", async () => {
  const go = async (min, status = 200) => {
    const real = globalThis.fetch;
    const out = {};
    const pub = [];
    globalThis.fetch = async (url) => (status !== 200 ? new Response("TEST-9731", { status }) : Response.json(String(url).includes("search") ? { issues: [{ key: "TEST-9731" }] } : { fields: { created: ago(9000) }, changelog: { total: 1, histories: [{ created: ago(min), items: [{ field: "labels", fromString: "", toString: "ai-ready" }] }] } }));
    const core = { info: (m) => pub.push(m), setOutput: (k, v) => { out[k] = v; pub.push(v); }, setFailed: (m) => { out.failed = true; pub.push(m); } };
    try {
      await Eye.findTicket({ core, now: NOW, env: { BANTOHAN_EYE_JIRA_PROJECT: "TEST", JIRA_BASE_URL: "https://jira.example", JIRA_EMAIL: "e", JIRA_API_TOKEN: "jira-secret" } });
    } finally {
      globalThis.fetch = real;
    }
    for (const s of SECRET) assert.ok(!pub.join("\n").includes(s), s);
    return out;
  };
  assert.deepEqual(await go(14), {});
  const o = await go(16);
  assert.match(o.id, /^[0-9a-f]{16}$/);
  assert.equal(o.late, "false");
  assert.equal((await go(106)).late, "true");
  assert.deepEqual(await go(16, 500), { failed: true });
  const added = { created: ago(500), items: [{ field: "labels", fromString: "", toString: "ai-ready" }] };
  assert.equal(Eye.readyAt({ total: 101, histories: [added] }, ago(10)), null, "読めていない履歴に、付け直しがあるかもしれない");
  assert.equal(Eye.readyAt({ total: 101, histories: [] }, ago(10)), null);
});

test("ワークフロー: 変数が空なら動かない。鍵は専用の Environment、権限は設計の表だけ", () => {
  const read = (f) => require("node:fs").readFileSync(require("node:path").join(__dirname, "../../workflows", f), "utf8");
  const yml = read("bantohan-eye.yml");
  assert.equal((yml.match(/^    if: .*vars\.BANTOHAN_EYE == /gm) ?? []).length, 2);
  assert.ok(yml.includes("environment: eye"));
  assert.deepEqual(yml.match(/permission-\S+: \S+/g), ["permission-pull-requests: read", "permission-issues: read", "permission-actions: read", "permission-statuses: write"]);
  assert.ok(!/secret-card-repo|TEST-/.test(yml));
  assert.ok(read("bantohan-watchdog.yml").includes("if: always() && vars.BANTOHAN_EYE != ''"));
});
