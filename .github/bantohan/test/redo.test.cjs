"use strict";
// 落ちた Claude の自動のやり直しと、返事の無い Codex への頼み直し。二重に動かないことと、守りで止まったものを動かさないこと
const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const C = require("../command.cjs");
const G = require("../gate.cjs");
const Redo = require("../redo.cjs");
const F = require("../faults.cjs");
const IO = require("../io.cjs");
const Rec = require("../recovery.cjs");
const R = require("../rules.cjs");

const repo = { owner: "o", repo: "r" };
const RUN = "AIBAGAN-90-r1";
const HEAD = "a".repeat(40);
const undo = [];
const patch = (o, k, v) => { const old = o[k]; undo.push(() => { o[k] = old; }); o[k] = v; };
const env = { ...process.env };
afterEach(() => { while (undo.length) undo.pop()(); process.env = { ...env }; });
const minAgo = (m) => new Date(Date.now() - m * 60000).toISOString();

const job = (guard, conclusion = "failure") => ({ name: "claude", status: "completed", conclusion, steps: [{ name: R.CLAUDE_GUARD_STEP, conclusion: guard }] });

// ロック・実行の一覧・PR の偽物。起動した実行は一覧に載る
function world(mode, over = {}, opt = {}) {
  const w = {
    state: { ...R.initialState({ version_id: "old" }), stage: mode === "fix" ? "PR_OPEN" : "STARTED", run_id: RUN, jira: "AIBAGAN-90", issue: 9, ...(mode === "fix" ? { pr: 5, fix_requested_for: HEAD } : {}), ...over },
    job: job("success"),
    head: HEAD,
    prs: [],
    did: [],
    said: [],
    writes: 0,
    dispatchFails: 0, // HTTP の状態。0 なら成功
    branch: false,
    rules: [],
    requests: [],
    busy: false,
    ...opt,
  };
  patch(IO, "readLock", async () => ({ sha: "s", state: structuredClone(w.state) }));
  patch(IO, "updateLock", async (_g, _r, _e, decide) => {
    // 本物と同じく、読んだ後に他が書いていたら負けて、読み直す
    for (let i = 0; i < 3; i++) {
      const seen = w.writes;
      const d = await decide(structuredClone(w.state));
      if (!d) return { done: false, lock: { state: w.state } };
      await new Promise((r) => setImmediate(r));
      if (w.writes !== seen) continue;
      w.state = d.next;
      w.writes++;
      return { done: true, lock: { state: w.state } };
    }
    return { done: false };
  });
  patch(IO, "verifyRules", async () => w.rules);
  patch(IO, "listRuns", async (_g, _r, file) => file === "bantohan-codex-request.yml" ? w.requests : [
    { id: 1, run_attempt: 1, display_title: `bantohan-claude ${mode} ${RUN}` },
    { id: 2, run_attempt: 1, display_title: `bantohan-claude ${mode} ${RUN}0` }, // 名前が似た別の run
  ]);
  patch(IO, "runJobs", async (_g, _r, id) => (id === 1 ? [w.job] : [job("success", "success")]));
  patch(IO, "dispatch", async (_g, _r, file, inputs) => { if (w.dispatchFails) throw Object.assign(new Error(`HTTP ${w.dispatchFails}`), { status: w.dispatchFails }); w.did.push({ file, ...inputs }); });
  patch(IO, "findRunPRs", async () => w.prs);
  patch(IO, "claudeBusy", async () => w.busy);
  patch(IO, "notify", async (_c, t) => w.said.push(t));
  patch(IO, "issueComment", async () => {});
  patch(IO, "setGate", async () => true);
  patch(F, "fakeOnce", async () => null);
  w.github = { rest: { pulls: { get: async () => ({ data: { number: 5, state: "open", merged: false, head: { sha: w.head } } }) }, git: { getRef: async () => { if (!w.branch) throw Object.assign(new Error("none"), { status: 404 }); return {}; } } } };
  Object.assign(process.env, { RUN_ID: RUN, MODE: mode, CLAUDE_RESULT: "failure", BANTOHAN_PAUSED: "false", BANTOHAN_RECOVERY: "on" });
  w.cfg = { paused: false, recovery: "on", appLogin: "bantohan-control[bot]" };
  w.after = () => C.afterClaude({ github: w.github, context: { repo, runId: 1 }, core: { setOutput() {}, info() {} } });
  w.recover = () => G.recover({ github: w.github, repo, cfg: w.cfg, evidence: {}, lock: { state: structuredClone(w.state) } });
  return w;
}

test("やり直してよい落ち方: 始めてよいと確かめた後の失敗だけ", () => {
  assert.equal(R.claudeCrashed(job("success")), true);
  assert.equal(R.claudeCrashed(job("skipped")), true, "取り出しなど、確かめる前の失敗");
  assert.equal(R.claudeCrashed(job("failure")), false, "守りの確認で止まった");
  for (const c of ["success", "cancelled", "timed_out", "skipped"]) assert.equal(R.claudeCrashed(job("success", c)), false, c);
  assert.equal(R.claudeCrashed({ ...job("success"), status: "in_progress", conclusion: null }), false);
  assert.equal(R.claudeCrashed({ ...job("success"), steps: [] }), false);
  assert.equal(R.claudeCrashed(undefined), false);
});

test("手順の名前が、ワークフローと判定でそろっている", () => {
  const y = fs.readFileSync(path.join(__dirname, "../../workflows/bantohan-claude.yml"), "utf8");
  assert.ok(y.includes(`id: lock\n        name: ${R.CLAUDE_GUARD_STEP}\n`));
});

test("実装が落ちたら1回だけやり直し、2回目は止まる", async () => {
  const w = world("implement");
  await w.after();
  assert.equal(w.state.stage, "STARTED");
  assert.equal(w.state.counts.implement_retry, 1);
  assert.deepEqual(w.did, [{ file: "bantohan-claude.yml", mode: "implement", run_id: RUN, pr: "" }]);
  await w.after();
  assert.equal(w.state.stage, "BLOCKED");
  assert.equal(w.did.length, 1);
});

test("やり直した直後の見回りは、まだ一覧に出ていない実行を「終わった」と数えない", async () => {
  const w = world("implement");
  await w.after();
  await w.recover();
  assert.equal(w.state.stage, "STARTED");
  assert.equal(w.did.length, 1);
  w.state.redo_at = minAgo(4);
  await w.recover();
  assert.equal(w.state.stage, "BLOCKED", "やり直しも終わっていて PR が無ければ止まる");
  assert.equal(w.did.length, 1);
});

test("同時に2つの見回りが見つけても、起動は1つ", async () => {
  for (const mode of ["implement", "fix"]) {
    const w = world(mode);
    const s = structuredClone(w.state);
    const a = { github: w.github, repo, cfg: w.cfg, evidence: {}, s, head: HEAD };
    const r = await Promise.all([Redo[mode](a), Redo[mode](a), Redo[mode](a)]);
    assert.deepEqual(r, [true, true, true], "負けたほうも、止める処理に進まない");
    assert.equal(w.did.length, 1, mode);
  }
});

test("記録のジョブが動かなかったときは、見回りが拾ってやり直す。動いている間は触らない", async () => {
  const w = world("implement", {}, { busy: true });
  await w.recover();
  assert.equal(w.writes, 0);
  w.busy = false;
  await w.recover();
  assert.equal(w.did.length, 1);
  assert.equal(w.state.counts.implement_retry, 1);
});

test("守りで止まったもの・取り消し・PR なしの完了・停止中・おかしな PR では、やり直さず止まる", async () => {
  const cases = {
    "守りの確認": [{}, { job: job("failure") }],
    "取り消し": [{}, { job: job("success", "cancelled") }],
    "完了したが PR なし": [{}, { job: job("success", "success") }],
    "条件に合わない PR": [{}, { prs: [{ title: RUN, state: "open", head: { ref: "x" }, user: {} }] }],
  };
  for (const [name, [over, opt]] of Object.entries(cases)) {
    const w = world("implement", over, opt);
    await w.after();
    assert.equal(w.did.length, 0, name);
    assert.equal(w.state.stage, "BLOCKED", name);
  }
  const p = world("implement");
  process.env.BANTOHAN_PAUSED = "true";
  await p.after();
  assert.equal(p.did.length, 0, "停止中");
});

test("BLOCKED・戻す予定あり・他の run は、どこからも動かさない", async () => {
  for (const over of [{ stage: "BLOCKED", blocked_from: "STARTED", reason: "想定外" }, { restore_pending: { reason: "x" } }, { run_id: "AIBAGAN-91-r1" }]) {
    const w = world("implement", over);
    await w.after();
    assert.equal(w.did.length, 0, JSON.stringify(over));
    assert.equal(w.state.counts.implement_retry, 0);
  }
});

test("起動できなければ回数を戻して止まる(人のやり直しを使い切らない)", async () => {
  const w = world("implement", {}, { dispatchFails: 422 });
  await w.after();
  assert.equal(w.state.stage, "BLOCKED");
  assert.equal(w.state.counts.implement_retry, 0);
});

test("修正: HEAD ごとに1回だけやり直す。修正の回数は増やさない", async () => {
  const w = world("fix");
  w.state.counts.fix = 1;
  await w.after();
  await w.after();
  assert.deepEqual(w.did, [{ file: "bantohan-claude.yml", mode: "fix", run_id: RUN, pr: "5" }]);
  assert.equal(w.state.counts.fix, 1);
  assert.match(w.said.at(-1), /修正ジョブが failure/);
});

test("修正: push してから落ちたら、やり直さず新しい HEAD の判定に任せる", async () => {
  const w = world("fix", {}, { head: "b".repeat(40) });
  await w.after();
  assert.equal(w.did.length, 0);
  const g = world("fix", {}, { job: job("failure") });
  await g.after();
  assert.equal(g.did.length, 0, "守りの確認で止まった修正");
});

// ---------- Codex ----------

const pend = { head: HEAD, fail: [], pend: ["HEADに対するCodexのレビューがまだ無い"], codexMissing: true };

test("Codex に頼み直すのは、返事が何も無く、待ちが Codex だけのとき", () => {
  assert.equal(R.codexSilent({}, pend, false), true);
  assert.equal(R.codexSilent({ codex_retry_for: "b" }, pend, false), true);
  assert.equal(R.codexSilent({ codex_retry_for: HEAD }, pend, false), false, "頼み直し済み");
  assert.equal(R.codexSilent({}, pend, true), false, "停止中");
  assert.equal(R.codexSilent({}, { ...pend, codexMissing: false }, false), false, "実行中・上限");
  assert.equal(R.codexSilent({}, { ...pend, pend: ["test が実行中", ...pend.pend] }, false), false);
  assert.equal(R.codexSilent({}, { ...pend, fail: ["守るファイルの変更"] }, false), false);
});

// judge を通しで動かす。test は合格、Codex は codex の返事
function gateWorld(over = {}, codex = { ok: false, pending: true, missing: true, why: ["HEADに対するCodexのレビューがまだ無い"] }) {
  const w = world("fix", { fix_requested_for: null, codex_requested_for: HEAD, gate_wait_since: minAgo(31), gate_wait_head: HEAD, ...over });
  w.gates = [];
  patch(IO, "isLegitPR", () => true);
  patch(IO, "acceptanceFiles", async () => []);
  patch(IO, "treeSha", async () => "t");
  patch(IO, "verifyTested", async () => ({ ok: true, testRun: {} }));
  patch(IO, "verifyCodex", async () => codex);
  patch(IO, "setGate", async (_g, _r, _s, state) => { w.gates.push(state); return true; });
  w.github.paginate = async () => [];
  w.github.rest.pulls.listFiles = {};
  w.github.rest.repos = { getBranch: async () => ({ data: { commit: { sha: "m" } } }), compareCommitsWithBasehead: async () => ({ data: { behind_by: 0 } }) };
  w.judge = () => G.judge({ github: w.github, context: { repo, payload: {} }, core: { setOutput() {}, info() {} } });
  return w;
}

test("Codex が30分黙っていたら1回だけ頼み直し、さらに30分待ってだめなら不合格", async () => {
  const w = gateWorld();
  await w.judge();
  assert.deepEqual(w.did, [{ file: "bantohan-codex-request.yml", run_id: RUN, pr: "5", head: HEAD }]);
  assert.ok(!w.gates.includes("failure"));
  await w.judge();
  assert.equal(w.did.length, 1, "待っている間は頼まない");
  w.state.gate_wait_since = minAgo(31);
  await w.judge();
  assert.equal(w.did.length, 1);
  assert.equal(w.gates.at(-1), "failure");
});

test("Codex: 同時に2つの判定が動いても頼み直しは1回。控えに頼んでいたら控えに頼み直す", async () => {
  const w = gateWorld({ codex_backup_for: HEAD });
  await Promise.all([w.judge(), w.judge()]);
  assert.equal(w.did.length, 1);
  assert.equal(w.did[0].backup, "true");
});

test("Codex: 実行中の返事・停止中には頼み直さない。起動できなければ予約を戻す", async () => {
  const running = gateWorld({}, { ok: false, pending: true, why: ["実行中"] });
  await running.judge();
  assert.equal(running.did.length, 0);
  const paused = gateWorld();
  process.env.BANTOHAN_PAUSED = "true";
  await paused.judge();
  assert.equal(paused.did.length, 0);
  const down = gateWorld();
  down.dispatchFails = 422;
  await assert.rejects(down.judge(), /422/);
  assert.equal(down.state.codex_retry_for, null);
  down.dispatchFails = 0;
  await down.judge();
  assert.equal(down.did.length, 1);
});

// ---------- 共通の関門 ----------

test("無効・試験の対象外・main のルールの食い違い・push 済みでは、やり直さず止まる", async () => {
  const cases = {
    "無効": (w) => { process.env.BANTOHAN_RECOVERY = ""; },
    "読めない値": (w) => { process.env.BANTOHAN_RECOVERY = "true"; },
    "別の run の試験中": (w) => { process.env.BANTOHAN_RECOVERY = "AIBAGAN-91-r1"; },
    "main のルールが違う": (w) => { w.rules = ["削除の禁止が無い"]; },
    "PR の前に push 済み": (w) => { w.branch = true; },
  };
  for (const [name, set] of Object.entries(cases)) {
    const w = world("implement");
    set(w);
    await w.after();
    assert.equal(w.did.length, 0, name);
    assert.equal(w.state.stage, "BLOCKED", name);
    assert.equal(w.state.counts.implement_retry, 0, name);
  }
});

test("試験: 変数に書いた run だけやり直す", async () => {
  const w = world("implement");
  process.env.BANTOHAN_RECOVERY = RUN;
  await w.after();
  assert.equal(w.did.length, 1);
});

test("起動できたか分からないときは、回数を戻さず止まる", async () => {
  const w = world("implement", {}, { dispatchFails: 502 });
  await w.after();
  assert.equal(w.state.stage, "BLOCKED");
  assert.equal(w.state.counts.implement_retry, 1);
  const g = gateWorld();
  g.dispatchFails = 502;
  await g.judge();
  assert.equal(g.state.codex_retry_for, HEAD);
  assert.match(g.said.at(-1), /届いたか分かりません/);
  g.dispatchFails = 0;
  await g.judge();
  assert.equal(g.did.length, 0, "二重に頼まない");
});

test("Codex: 前の依頼の実行がまだ動いていれば頼み直さない。無効なら今までどおり不合格", async () => {
  const w = gateWorld();
  w.requests = [{ status: "queued", display_title: `bantohan-codex-request ${RUN} PR#5` }];
  await w.judge();
  assert.equal(w.did.length, 0);
  const off = gateWorld();
  process.env.BANTOHAN_RECOVERY = "";
  await off.judge();
  assert.equal(off.did.length, 0);
  assert.equal(off.gates.at(-1), "failure");
});

test("関門: 読んだ後にロックが変わっていたら通さない。読めないときも通さない", async () => {
  const w = world("implement");
  const ask = () => Rec.refuse({ github: w.github, repo, cfg: w.cfg, runId: RUN, stage: "STARTED" });
  assert.deepEqual(await ask(), []);
  for (const over of [{ restore_pending: { reason: "x" } }, { stage: "BLOCKED" }, { run_id: "AIBAGAN-91-r1" }]) {
    const before = w.state;
    w.state = { ...before, ...over };
    assert.equal((await ask()).length, 1, JSON.stringify(over));
    w.state = before;
  }
  patch(IO, "verifyRules", async () => { throw new Error("HTTP 503"); });
  assert.match((await ask())[0], /確かめられない/);
});
