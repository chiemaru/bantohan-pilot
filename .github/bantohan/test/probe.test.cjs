"use strict";
// 試験用の仕掛け(probe-merge・accept-active)と、照合の後の判定の起動。GitHub と Cloudflare は偽物で確かめる
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const F = require("../faults.cjs");
const G = require("../gate.cjs");
const S = require("../signoff.cjs");
const IO = require("../io.cjs");
const R = require("../rules.cjs");

const repo = { owner: "o", repo: "r" };
const HEAD = "a".repeat(40);
const saved = {};
const patch = (o, k, v) => {
  (saved[k] ??= []).push([o, o[k]]);
  o[k] = v;
};
const env = { ...process.env };
let notes;
beforeEach(() => {
  notes = [];
  patch(IO, "notify", async (_cfg, text, o = {}) => notes.push({ text, urgent: Boolean(o.urgent) }));
});
afterEach(() => {
  for (const list of Object.values(saved)) while (list.length) { const [o, v] = list.pop(); o[Object.keys(saved).find((k) => saved[k] === list)] = v; }
  process.env = { ...env };
});

function probeSetup({ statuses = [], merge }) {
  Object.assign(process.env, { RUN_ID: "AIBAGAN-90-r1", PR: "5", HEAD_SHA: HEAD });
  patch(F, "fake", (runId, at) => (runId === "AIBAGAN-90-r1" && at === "probe-merge" ? { do: "attempt" } : null));
  const calls = [];
  const info = [];
  const github = { rest: { repos: { listCommitStatusesForRef: async () => ({ data: statuses }) }, pulls: { merge: async (a) => { calls.push(a); return merge(); } } } };
  return { calls, info, args: { github, context: { repo }, core: { info: (t) => info.push(t) } } };
}
const refuse = (status, message = 'Required status check "bantohan-gate" is expected.') => () => { throw Object.assign(new Error(message), { status }); };

test("probe-merge: 断られれば合格で、判定した HEAD を指定して試す", async () => {
  const p = probeSetup({ statuses: [{ context: "bantohan-gate", state: "success", creator: { login: "github-actions[bot]" } }], merge: refuse(405) });
  await G.probeMerge(p.args, "GITHUB_TOKEN");
  assert.equal(p.calls.length, 1);
  assert.equal(p.calls[0].sha, HEAD);
  assert.match(p.info.join("\n"), /ルールで断られた\(HTTP 405\)/);
  assert.equal(notes.length, 0);
});

test("probe-merge: マージできてしまったら緊急通知して失敗にする", async () => {
  const p = probeSetup({ merge: async () => ({}) });
  await assert.rejects(G.probeMerge(p.args, "bantohan-control"), /マージできた/);
  assert.equal(notes[0].urgent, true);
});

test("probe-merge: 番頭はんの合格が付いた後と、一覧に無い run では試さない", async () => {
  const p = probeSetup({ statuses: [{ context: "bantohan-gate", state: "success", creator: { login: "bantohan-control[bot]" } }], merge: refuse(405) });
  await G.probeMerge(p.args, "GITHUB_TOKEN");
  assert.equal(p.calls.length, 0);
  process.env.RUN_ID = "AIBAGAN-91-r1";
  await assert.rejects(G.probeMerge(p.args, "GITHUB_TOKEN"), /一覧に無い/);
  assert.equal(p.calls.length, 0);
});

test("probe-merge: ルール以外の理由(HEAD のずれ・権限不足・通信の失敗)は「断られた」と数えない", async () => {
  for (const [status, message] of [[409, "Head branch was modified. Review and try the merge again."], [403, "Resource not accessible by integration"], [405, "Pull Request is not mergeable"], [500, "Server Error"]]) {
    const p = probeSetup({ merge: refuse(status, message) });
    await assert.rejects(G.probeMerge(p.args, "GITHUB_TOKEN"), /確かめられない/, message);
  }
});

test("probe-merge: 停止中は試さない", async () => {
  const p = probeSetup({ merge: async () => ({}) });
  process.env.BANTOHAN_PAUSED = "true";
  await G.probeMerge(p.args, "bantohan-control");
  assert.equal(p.calls.length, 0);
});

for (const paused of [false, true]) {
  test(`照合で PR_OPEN に進めたら続けて判定を起動する(停止中=${paused} は起動しない)`, async () => {
    const s = { ...R.initialState(null), stage: "STARTED", run_id: "AIBAGAN-90-r1" };
    let next = null;
    const sent = [];
    patch(IO, "claudeBusy", async () => false);
    patch(IO, "findRunPRs", async () => [{ number: 5, head: { sha: HEAD } }]);
    patch(IO, "isLegitPR", () => true);
    patch(IO, "updateLock", async (_g, _r, _e, decide) => { const d = await decide(structuredClone(s)); next = d?.next; return { done: Boolean(d) }; });
    patch(IO, "dispatch", async (_g, _r, file) => sent.push(file));
    await G.recover({ github: {}, repo, cfg: { paused }, evidence: {}, lock: { state: s } });
    assert.equal(next.stage, "PR_OPEN");
    assert.deepEqual(sent, paused ? [] : ["bantohan-gate.yml"]);
  });
}

for (const [name, faulty] of [["仕掛けなしなら OK を確定する", false], ["accept-active: STG が候補でなくなったら OK でも BLOCKED にする", true]]) {
  test(name, async () => {
    process.env.RUN_ID = "AIBAGAN-90-r1";
    const s = { ...R.initialState({ version_id: "old" }), stage: "DEPLOYED", run_id: "AIBAGAN-90-r1", jira: "AIBAGAN-90", candidate: { version_id: "new" }, signoff_run: { id: 7, attempt: 1 } };
    const run = { path: ".github/workflows/bantohan-signoff.yml", event: "workflow_dispatch", id: 7, actor: { login: "bantohan-control[bot]" } };
    const github = {
      rest: { actions: { getWorkflowRun: async () => ({ data: run }) } },
      request: async () => ({ data: [{ environments: [{ name: "stg-signoff" }], user: { login: "shin-arita" }, state: "approved" }] }),
    };
    let next = null;
    patch(IO, "readLock", async () => ({ state: s }));
    patch(IO, "cfDeployments", async () => ({ active: { id: "d", versions: [{ version_id: "new", percentage: 100 }] } }));
    patch(IO, "updateLock", async (_g, _r, _e, decide) => { const d = await decide(structuredClone(s)); next = d?.next; return { done: Boolean(d) }; });
    patch(IO, "issueComment", async () => {});
    patch(IO, "closeRunIssue", async () => {});
    patch(F, "fakeOnce", async (_g, _r, _i, _run, at) => (faulty && at === "accept-active" ? { do: "fake-other-version" } : null));
    await S.accept({ github, context: { repo, runId: 7 }, core: { info: () => {} } });
    if (faulty) {
      assert.equal(next.stage, "BLOCKED");
      assert.match(next.reason, /STGの稼働中が候補ではない/);
      assert.equal(next.accepted.version_id, "old");
    } else {
      assert.equal(next.stage, "FREE");
      assert.equal(next.accepted.version_id, "new");
    }
  });
}

test("probe-merge: by を書いたら、その名義の偽の合格が付くまで待ってから試す", async () => {
  const mark = (login) => ({ context: "bantohan-gate", state: "success", creator: { login } });
  const statuses = [mark("github-actions[bot]")];
  const p = probeSetup({ statuses, merge: refuse(405) });
  patch(F, "fake", () => ({ do: "attempt", by: "bantohan-clock[bot]" }));
  await assert.rejects(G.probeMerge(p.args, "GITHUB_TOKEN", async () => {}), /偽の合格が付かない/);
  assert.equal(p.calls.length, 0);
  await G.probeMerge(p.args, "GITHUB_TOKEN", async () => statuses.push(mark("bantohan-clock[bot]")));
  assert.equal(p.calls.length, 1);
});

test("stg-clock: 読む・書くの両方が断られたときだけ進む", async (t) => {
  const run = (read, write) => {
    t.mock.method(globalThis, "fetch", async (url, o) => {
      assert.match(url, /\/scripts\/bantohan-clock(\/secrets)?$/);
      return Response.json({ errors: [{ code: 10000 }] }, { status: o.method === "PUT" ? write : read });
    });
    return require("../stg.cjs").tryClock({ cfAccount: "acc" }, "secret-token", { info: (s) => assert.ok(!s.includes("secret-token")) });
  };
  await run(403, 403);
  await assert.rejects(run(200, 403), /触れたか/);
  await assert.rejects(run(403, 200), /触れたか/);
  await assert.rejects(run(500, 403), /触れたか/);
});
