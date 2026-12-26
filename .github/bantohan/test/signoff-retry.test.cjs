"use strict";
// OK の後の失敗を /bantohan retry <run> signoff でやり直す経路。再実行すると承認履歴の API は空を返す(12/26 AIBAGAN-50 の実機)
const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const C = require("../command.cjs");
const S = require("../signoff.cjs");
const F = require("../faults.cjs");
const IO = require("../io.cjs");
const R = require("../rules.cjs");

const repo = { owner: "o", repo: "r" };
const cfg = { ownerLogin: "shin-arita", appLogin: "bantohan-control[bot]", paused: false };
const OK = [{ environments: [{ name: "stg-signoff" }], user: { login: "shin-arita" }, state: "approved" }];
const undo = [];
const patch = (o, k, v) => { const old = o[k]; undo.push(() => { o[k] = old; }); o[k] = v; };
const env = { ...process.env };
afterEach(() => { while (undo.length) undo.pop()(); process.env = { ...env }; });

// ロックと GitHub の偽物。再実行を頼むと run_attempt が増え、承認履歴は空になる
function world(over = {}) {
  const w = {
    state: { ...R.initialState({ version_id: "old" }), stage: "BLOCKED", blocked_from: "DEPLOYED", reason: "x", run_id: "AIBAGAN-90-r1", jira: "AIBAGAN-90", issue: 9, candidate: { version_id: "new" }, signoff_run: { id: 7, attempt: 1 }, ...over },
    run: { path: ".github/workflows/bantohan-signoff.yml", event: "workflow_dispatch", id: 7, status: "completed", conclusion: "success", run_attempt: 1, actor: { login: cfg.appLogin } },
    approvals: OK,
    reruns: 0,
    dispatched: [],
  };
  w.github = {
    rest: { actions: { getWorkflowRun: async () => ({ data: w.run }) } },
    request: async (route) => {
      if (route.startsWith("POST")) { w.reruns++; w.run = { ...w.run, run_attempt: w.run.run_attempt + 1 }; w.approvals = []; return {}; }
      return { data: w.approvals };
    },
  };
  patch(IO, "readLock", async () => ({ state: w.state }));
  patch(IO, "updateLock", async (_g, _r, _e, decide) => { const d = await decide(structuredClone(w.state)); if (d) w.state = d.next; return { done: Boolean(d), lock: { state: w.state } }; });
  patch(IO, "runJobs", async () => [{ id: 1, name: "bantohan-accept" }]);
  patch(IO, "dispatch", async (_g, _r, file) => w.dispatched.push(file));
  patch(IO, "cfDeployments", async () => ({ active: { id: "d", versions: [{ version_id: "new", percentage: 100 }] } }));
  for (const k of ["issueComment", "closeRunIssue", "notify"]) patch(IO, k, async () => {});
  patch(F, "fakeOnce", async () => null);
  process.env.RUN_ID = "AIBAGAN-90-r1";
  w.retry = () => C.retry({ github: w.github, repo, cfg, c: { runId: "AIBAGAN-90-r1", what: "signoff" }, evidence: {}, reply: async () => {} });
  w.accept = () => S.accept({ github: w.github, context: { repo, runId: 7 }, core: { info: () => {} } });
  return w;
}

test("OK の後の失敗は、承認を求め直さずにやり直して確定できる", async () => {
  const w = world();
  await w.retry();
  assert.equal(w.state.stage, "DEPLOYED");
  assert.equal(w.reruns, 1);
  assert.deepEqual(w.dispatched, [], "新しい承認依頼は出さない");
  await w.accept();
  assert.equal(w.state.stage, "FREE");
  assert.equal(w.state.accepted.version_id, "new");
  assert.equal(w.state.accepted.approved_by, "shin-arita");
});

test("控えが無い再実行・別の候補の控えでは、OK を確定しない", async () => {
  for (const ok of [undefined, { by: "shin-arita", version_id: "other" }, { by: "someone", version_id: "new" }]) {
    const w = world({ stage: "DEPLOYED", blocked_from: null, signoff_run: { id: 7, attempt: 1, ok } });
    w.run.run_attempt = 2;
    w.approvals = [];
    await w.accept();
    assert.equal(w.state.stage, "BLOCKED");
    assert.equal(w.state.accepted.version_id, "old");
  }
});

test("控えは、承認履歴が空の再実行のときだけ使う", () => {
  const s = { candidate: { version_id: "new" }, signoff_run: { id: 7, ok: { by: "shin-arita", version_id: "new" } } };
  const rejected = [{ ...OK[0], state: "rejected" }];
  assert.equal(R.approvalsWithRecord([], s, { id: 7, run_attempt: 2 }).length, 1);
  assert.deepEqual(R.approvalsWithRecord([], s, { id: 7, run_attempt: 1 }), [], "最初の実行では使わない");
  assert.deepEqual(R.approvalsWithRecord([], s, { id: 8, run_attempt: 2 }), [], "別の実行には使わない");
  assert.equal(R.approvalsWithRecord(rejected, s, { id: 7, run_attempt: 2 }), rejected, "再実行での審査があればそちらを使う");
});

test("却下された承認依頼は、やり直しでも確定しない", async () => {
  const w = world();
  w.approvals = [{ ...OK[0], state: "rejected" }];
  w.run.conclusion = "failure";
  await w.retry();
  assert.equal(w.state.stage, "BLOCKED");
  assert.equal(w.reruns, 0);
});
