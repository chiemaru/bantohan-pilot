"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const B = require("../bell.cjs");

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

function fake() {
  const did = [];
  const github = {
    paginate: async () => [],
    rest: { actions: { listRepoWorkflows: {}, createWorkflowDispatch: async (o) => did.push(o.workflow_id), listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }) } },
  };
  return { did, a: { github, context: { repo: { owner: "o", repo: "r" } }, core: { info() {} } } };
}
function withEnv(t, vars) {
  for (const [k, v] of Object.entries(vars)) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => (old === undefined ? delete process.env[k] : (process.env[k] = old)));
  }
}

test("合図で /bantohan check と同じ2つを起こす。停止中は何も起こさない", async (t) => {
  const on = fake();
  await B.patrol(on.a);
  assert.deepEqual(on.did, ["bantohan-gate.yml", "bantohan-watchdog.yml"]);
  withEnv(t, { BANTOHAN_PAUSED: "true", BANTOHAN_CLOCK_URL: "https://clock.test" });
  const off = fake();
  await B.patrol(off.a);
  await B.findStart(off.a);
  await B.watchClock(off.a);
  assert.deepEqual(off.did, []);
});

test("時計に届かなければ置き直しを起こす。住所が未登録なら何もしない", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("down"); });
  t.mock.method(console, "log", () => {});
  const none = fake();
  await B.watchClock(none.a);
  assert.deepEqual(none.did, []);
  withEnv(t, { BANTOHAN_CLOCK_URL: "https://clock.test" });
  const f = fake();
  await B.watchClock(f.a);
  assert.deepEqual(f.did, ["bantohan-clock-deploy.yml"]);
});

test("合図の受け口: 決まった App の決まった名前の印だけ。印の説明やリンクは読まない", () => {
  const y = fs.readFileSync(path.join(__dirname, "../../workflows/bantohan-bell.yml"), "utf8");
  assert.match(y, /github\.event\.context == 'bantohan-bell' &&\s+vars\.BANTOHAN_BELL_LOGIN != '' &&\s+github\.event\.sender\.login == vars\.BANTOHAN_BELL_LOGIN/);
  assert.deepEqual([...new Set(y.match(/github\.event\.[a-z_.]+/g))].sort(), ["github.event.context", "github.event.sender.login"]);
});

test("時計が Slack に送れずにいたら、番頭はんから知らせる。時計は動いているので置き直さない", async (t) => {
  withEnv(t, { BANTOHAN_CLOCK_URL: "https://clock.test", SLACK_WEBHOOK_URL: "https://hooks.slack.test/x" });
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  const said = [];
  globalThis.fetch = async (url, o) => {
    if (o?.method === "POST") said.push(JSON.parse(o.body).text);
    return { ok: true, status: 200, json: async () => ({ last_run_at: new Date().toISOString(), unsent: 2 }) };
  };
  const w = fake();
  await B.watchClock(w.a);
  assert.equal(said.length, 1);
  assert.match(said[0], /2件/);
  assert.deepEqual(w.did, []);
});
