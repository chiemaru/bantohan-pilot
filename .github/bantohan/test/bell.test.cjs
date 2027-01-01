"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const B = require("../bell.cjs");
const IO = require("../io.cjs");

const now = Date.parse("2026-12-26T00:00:00Z");
const ago = (m) => new Date(now - m * 60000).toISOString();
const start = (key, m, login = "dots") => ({ user: { login }, body: `/bantohan start ${key}`, created_at: ago(m) });

test("始まっていないチケット: 同じ ai-ready に2回まで。付け直したら数え直す", () => {
  const t = [{ key: "AIBAGAN-1", readyAt: now - 60 * 60000 }, { key: "AIBAGAN-2", readyAt: now - 30 * 60000 }];
  assert.equal(B.pickStart(t, [], "dots"), "AIBAGAN-1");
  assert.equal(B.pickStart(t, [start("AIBAGAN-1", 50)], "dots"), "AIBAGAN-1");
  assert.equal(B.pickStart(t, [start("AIBAGAN-1", 50), start("AIBAGAN-1", 40)], "dots"), "AIBAGAN-2");
  assert.equal(B.pickStart(t, [start("AIBAGAN-1", 90), start("AIBAGAN-1", 80)], "dots"), "AIBAGAN-1"); // 付け直す前の分
  assert.equal(B.pickStart([{ key: "x; rm", readyAt: now }, { key: "AIBAGAN-3", readyAt: null }], [], "dots"), null);
  assert.equal(B.pickStart([], [], "dots"), null);
});

test("時計: 45分古ければ置き直す。置き直し中は待ち、1日2回でだめなら知らせる", () => {
  const T = (m) => now - m * 60000;
  const dep = (m, status = "completed") => ({ created_at: ago(m), status });
  assert.equal(B.clockAction(T(44), [], now), "ok");
  assert.equal(B.clockAction(T(45), [], now), "deploy");
  assert.equal(B.clockAction(null, [], now), "deploy");
  assert.equal(B.clockAction(T(60), [dep(20)], now), "wait");
  assert.equal(B.clockAction(T(60), [dep(90, "in_progress")], now), "wait");
  assert.equal(B.clockAction(T(120), [dep(60)], now), "deploy");
  assert.equal(B.clockAction(T(300), [dep(60), dep(120)], now), "notify");
});

const MAIN = "a".repeat(40);
function fake(runs = {}) {
  const did = [];
  const out = {};
  const github = {
    paginate: async () => [],
    rest: {
      repos: { getBranch: async () => ({ data: { commit: { sha: MAIN } } }) },
      actions: {
        listRepoWorkflows: {},
        createWorkflowDispatch: async (o) => did.push([o.workflow_id, o.inputs?.reason]),
        listWorkflowRuns: async (o) => ({ data: { workflow_runs: runs[o.workflow_id] ?? [] } }),
      },
    },
  };
  return { did, out, a: { github, context: { runId: 100, repo: { owner: "o", repo: "r" } }, core: { info() {}, setOutput: (k, v) => (out[k] = v) } } };
}
const ON = { BANTOHAN_RECOVERY: "on", BELL_ID: "77", BELL_SHA: MAIN };
function rules(t, why = []) {
  const old = IO.verifyRules;
  IO.verifyRules = async () => why;
  t.after(() => (IO.verifyRules = old));
}
function withEnv(t, vars) {
  for (const [k, v] of Object.entries(vars)) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => (old === undefined ? delete process.env[k] : (process.env[k] = old)));
  }
}

test("合図で /bantohan check と同じ2つを起こし、見回りに合図の番号を付ける", async (t) => {
  rules(t);
  withEnv(t, ON);
  const on = fake();
  await B.patrol(on.a);
  assert.deepEqual(on.did, [["bantohan-gate.yml", "bell"], ["bantohan-watchdog.yml", "bell-77"], ["bantohan-heartbeat.yml", "bell"]]);
  assert.equal(on.out.go, "true");
});

test("停止中・無効・ルールの食い違い・今の main でない合図では、何も起こさない", async (t) => {
  const cases = { "停止中": { BANTOHAN_PAUSED: "true" }, "無効": { BANTOHAN_RECOVERY: "" }, "古い main": { BELL_SHA: "b".repeat(40) }, "ルール": {} };
  for (const [name, v] of Object.entries(cases)) {
    await t.test(name, async (t2) => {
      rules(t2, name === "ルール" ? ["違う"] : []);
      withEnv(t2, { ...ON, BANTOHAN_CLOCK_URL: "https://clock.test", ...v });
      const f = fake();
      await B.patrol(f.a);
      if (name !== "古い main") {
        await B.findStart(f.a);
        await B.watchClock(f.a);
      }
      assert.deepEqual(f.did, []);
      assert.equal(f.out.go, "false");
    });
  }
});

test("1時間に6回を超えた合図は無視し、7回目に1回だけ知らせる。別の名義の印は数えない", async (t) => {
  rules(t);
  withEnv(t, ON);
  const said = [];
  const old = IO.notify;
  IO.notify = async (_c, x) => said.push(x);
  t.after(() => (IO.notify = old));
  const bell = (id, o = {}) => ({ id, display_title: `bantohan-bell ${id}`, conclusion: "success", created_at: new Date(Date.now() - 60000).toISOString(), ...o });
  const n = async (count) => {
    const runs = [...Array.from({ length: count - 1 }, (_, i) => bell(i + 1)), bell(100, { conclusion: null })];
    const noise = [bell(50, { conclusion: "skipped" }), bell(51, { display_title: "bantohan-bell -" }), bell(200), bell(52, { created_at: new Date(Date.now() - 2 * 3600e3).toISOString() })];
    const f = fake({ "bantohan-bell.yml": [...runs, ...noise] });
    await B.patrol(f.a);
    return f.did.length;
  };
  assert.deepEqual([await n(6), said.length], [3, 0]);
  assert.deepEqual([await n(7), said.length], [0, 1]);
  assert.deepEqual([await n(8), said.length], [0, 1]);
});

test("開始の命令がまだ処理中なら、次の命令を書かない", async (t) => {
  rules(t);
  withEnv(t, ON);
  const old = IO.readLock;
  t.after(() => (IO.readLock = old));
  let read = 0;
  IO.readLock = async () => { read++; return { state: { stage: "FREE" } }; };
  await B.findStart(fake({ "bantohan-command.yml": [{ status: "in_progress" }] }).a);
  assert.equal(read, 0);
});

test("時計に届かなければ置き直しを起こす。住所が未登録なら何もしない", async (t) => {
  rules(t);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("down"); });
  t.mock.method(console, "log", () => {});
  withEnv(t, ON);
  const none = fake();
  await B.watchClock(none.a);
  assert.deepEqual(none.did, []);
  withEnv(t, { BANTOHAN_CLOCK_URL: "https://clock.test" });
  const f = fake();
  await B.watchClock(f.a);
  assert.deepEqual(f.did.map((x) => x[0]), ["bantohan-clock-deploy.yml"]);
});

test("合図の見回りからの「息してまっか？」は、今日の報告が済んでいれば出さない。手動はいつでも出す", async () => {
  const H = require("../heartbeat.cjs");
  const go = async (reason, reported) => {
    const out = {};
    const actions = {
      listWorkflowRuns: async () => ({ data: { workflow_runs: [{ id: 1 }] } }),
      listJobsForWorkflowRun: async () => ({ data: { jobs: [{ name: "report", conclusion: reported ? "success" : "skipped" }] } }),
    };
    await H.due({ github: { rest: { actions }, paginate: async (fn, o) => (await fn(o)).data.workflow_runs }, context: { runId: 9, eventName: "workflow_dispatch", payload: { inputs: { reason } }, repo: {} }, core: { info() {}, setOutput: (k, v) => (out[k] = v) } });
    return out.go;
  };
  assert.deepEqual([await go("bell", true), await go("bell", false), await go("manual", true)], ["false", "true", "true"]);
});

test("合図の受け口: 決まった App の決まった名前の印だけ。印の説明やリンクは読まない", () => {
  const y = fs.readFileSync(path.join(__dirname, "../../workflows/bantohan-bell.yml"), "utf8");
  assert.match(y, /github\.event\.context == 'bantohan-bell' &&\s+vars\.BANTOHAN_BELL_LOGIN != '' &&\s+github\.event\.sender\.login == vars\.BANTOHAN_BELL_LOGIN/);
  assert.deepEqual([...new Set(y.match(/github\.event\.[a-z_.]+/g))].sort(), ["github.event.context", "github.event.id", "github.event.sender.login", "github.event.sha"]);
});

test("時計が Slack に送れずにいたら、番頭はんから知らせる。時計は動いているので置き直さない", async (t) => {
  rules(t);
  withEnv(t, { ...ON, BANTOHAN_CLOCK_URL: "https://clock.test", SLACK_WEBHOOK_URL: "https://hooks.slack.test/x" });
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  const said = [];
  globalThis.fetch = async (url, o) => {
    if (o?.method === "POST") said.push(JSON.parse(o.body).text);
    return { ok: true, status: 200, json: async () => ({ last_ok_at: new Date().toISOString(), unsent: 2 }) };
  };
  const w = fake();
  await B.watchClock(w.a);
  assert.equal(said.length, 1);
  assert.match(said[0], /2件/);
  assert.deepEqual(w.did, []);
});

test("古い10件がどれも書き済みでも、次のページのチケットを拾う", async (t) => {
  rules(t);
  withEnv(t, { ...ON, JIRA_BASE_URL: "https://jira.test", BANTOHAN_DOTS_LOGIN: "dots" });
  const old = IO.readLock;
  t.after(() => (IO.readLock = old));
  IO.readLock = async () => ({ state: { stage: "FREE" } });
  const ready = new Date(Date.now() - 3600e3).toISOString();
  const pages = { "": { issues: Array.from({ length: 10 }, (_, i) => ({ key: `AIBAGAN-${i + 1}` })), nextPageToken: "p2" }, p2: { issues: [{ key: "AIBAGAN-11" }] } };
  t.mock.method(globalThis, "fetch", async (u) => {
    const url = new URL(u);
    if (url.pathname.endsWith("/search/jql")) return Response.json(pages[url.searchParams.get("nextPageToken") ?? ""]);
    return Response.json({ fields: {}, changelog: { histories: [{ created: ready, items: [{ field: "labels", fromString: "", toString: "ai-ready" }] }] } });
  });
  const f = fake();
  f.a.github.rest.issues = { listForRepo: async () => ({ data: [{ number: 2 }] }), listComments: {} };
  const now = new Date().toISOString();
  f.a.github.paginate = async () => pages[""].issues.flatMap((i) => [1, 2].map(() => ({ user: { login: "dots" }, body: `/bantohan start ${i.key}`, created_at: now })));
  await B.findStart(f.a);
  assert.equal(f.out.key, "AIBAGAN-11");
});
