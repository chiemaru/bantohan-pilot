// bantohan-signoff(登録・bantohan-accept)と bantohan-settle。守るファイル。
"use strict";

const R = require("./rules.cjs");
const IO = require("./io.cjs");
const F = require("./faults.cjs");

function assertDispatcher(context, cfg) {
  const who = context.payload.sender?.login ?? context.actor;
  if (who !== cfg.appLogin) throw new Error(`起動した主体が bantohan-control ではない(${who})`);
}

async function register({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  assertDispatcher(context, cfg);
  const runId = process.env.RUN_ID;
  const versionId = process.env.VERSION_ID;
  if (!R.RE.runId.test(runId ?? "") || !R.RE.uuid.test(versionId ?? "")) throw new Error("入力の書式が違う");
  if (cfg.paused) throw new Error("BANTOHAN_PAUSED が true。承認依頼を出さない");
  const evidence = IO.evidenceFrom(context);
  const { active } = await IO.cfDeployments(cfg);
  const me = IO.thisRun(context);
  const r = await IO.updateLock(github, repo, evidence, (s) => {
    const o = R.checkOrder(s, { runId, stages: ["DEPLOYED"] }, false);
    if (!o.ok || s.candidate?.version_id !== versionId || s.signoff_run) return null;
    if (!R.deploysOnly(active, versionId)) {
      return { next: { ...s, stage: "BLOCKED", blocked_from: "DEPLOYED", reason: "承認依頼の時点でSTGの稼働中が候補ではない" }, summary: `bantohan-lock: blocked ${runId}` };
    }
    return { next: { ...s, signoff_run: { ...me, active_version: active.versions[0].version_id, at: new Date().toISOString() } }, summary: `bantohan-lock: signoff ${runId}` };
  });
  if (!r.done || r.lock.state.stage !== "DEPLOYED") throw new Error("承認依頼を登録できなかった");
  const s = r.lock.state;
  await IO.notify(cfg, `STG確認をお願いします: ${s.jira}(${runId})、PR #${s.pr}、マージ ${s.merge_sha.slice(0, 7)}、バージョン ${versionId}、${cfg.stgUrl}`);
}

async function accept({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const evidence = IO.evidenceFrom(context);
  const runId = process.env.RUN_ID;
  const run = (await github.rest.actions.getWorkflowRun({ ...repo, run_id: context.runId })).data;
  const history = (await github.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}/approvals", { ...repo, run_id: context.runId })).data;
  const lock = await IO.readLock(github, repo);
  const s = lock.state;
  const approvals = R.approvalsWithRecord(history, s, run);
  const why = R.validSignoff(s, run, cfg);
  if (s.run_id !== runId) why.push("run ID が違う");
  const forEnv = approvals.filter((a) => (a.environments ?? []).some((e) => e.name === "stg-signoff"));
  if (!(approvals.length === 1 && forEnv.length === 1 && forEnv[0].user?.login === cfg.ownerLogin && forEnv[0].state === "approved")) {
    why.push("stg-signoff への審査が「有田さんの承認1件」ではない");
  }
  let { active } = await IO.cfDeployments(cfg);
  // 試験用の仕掛け(V-26): 有効な承認依頼のときだけ、稼働中を確認済みの版にすり替える(1回だけ)
  if (!why.length && (await F.fakeOnce(github, repo, s.issue, runId, "accept-active"))) {
    active = { ...active, versions: [{ version_id: s.accepted?.version_id, percentage: 100 }] };
  }
  if (!R.deploysOnly(active, s.candidate?.version_id)) why.push("STGの稼働中が候補ではない");
  if (why.length) {
    // 有効な承認依頼でない古い実行は何も書き換えない
    if (R.validSignoff(s, run, cfg).length) return core.info(`何もしない: ${why.join(" / ")}`);
    await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "DEPLOYED" && st.run_id === runId ? { next: { ...st, stage: "BLOCKED", blocked_from: "DEPLOYED", reason: `OKを確定できない: ${why.join(" / ")}` }, summary: `bantohan-lock: blocked ${runId}` } : null,
    );
    return IO.notify(cfg, `${runId}: OKを確定できませんでした: ${why.join(" / ")}`, { urgent: true });
  }
  const accepted = { ...s.candidate, approved_by: forEnv[0].user.login, approved_at: new Date().toISOString() };
  const r = await IO.updateLock(github, repo, evidence, (st) =>
    st.stage === "DEPLOYED" && st.run_id === runId && !st.restore_pending && st.signoff_run?.id === context.runId
      ? { next: { ...R.initialState(accepted), counts: { ...R.initialState().counts, start_seq: st.counts.start_seq }, last_run_id: runId, reason: "accepted" }, summary: `bantohan-lock: accepted ${runId}` }
      : null,
  );
  if (!r.done) throw new Error(`OKの記録に失敗: ${r.why}`);
  const after = (await IO.cfDeployments(cfg)).active;
  if (!R.deploysOnly(after, accepted.version_id)) await IO.notify(cfg, `${runId}: OK直後にSTGの稼働中が accepted と違います`, { urgent: true });
  await IO.issueComment(github, repo, s.issue, `有田さんのOKを記録しました。run を終了します(accepted = \`${accepted.version_id}\`)。`);
  await IO.closeRunIssue(github, repo, s.issue, "accepted");
  await IO.notify(cfg, `${s.jira}(${runId})は有田さんのOKで完了しました`);
}

async function settle({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const evidence = IO.evidenceFrom(context);
  let runIdNum = context.payload.workflow_run?.id;
  if (context.eventName === "workflow_dispatch") {
    assertDispatcher(context, cfg);
    runIdNum = Number(process.env.SIGNOFF_RUN_ID);
  }
  if (!Number.isSafeInteger(runIdNum)) throw new Error("bantohan-signoff の実行IDが無い");
  const run = (await github.rest.actions.getWorkflowRun({ ...repo, run_id: runIdNum })).data;
  if (run.status !== "completed") return core.info("まだ終わっていない");
  const lock = await IO.readLock(github, repo);
  const s = lock.state;
  const invalid = R.validSignoff(s, run, cfg);
  if (invalid.length) return core.info(`有効な承認依頼ではないので何もしない: ${invalid.join(" / ")}`);
  if (run.conclusion === "success") return core.info("成功で終わった実行。bantohan-accept が記録済みのはず");
  let approvals = (await github.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}/approvals", { ...repo, run_id: run.id })).data;
  approvals = R.approvalsWithRecord(approvals, s, run);
  if (F.fake(s.run_id, "settle-approvals")) {
    // 試験用の仕掛け(V-28): 審査した人を Shin 以外にすり替える(審査が無ければ1件作る)
    const someone = { login: "bantohan-fault-someone" };
    approvals = approvals.length ? approvals.map((a) => ({ ...a, user: someone })) : [{ environments: [{ name: "stg-signoff" }], state: "approved", user: someone }];
    core.info("試験用の仕掛け: 承認履歴の審査した人をすり替えました");
  }
  const j = R.judgeApprovals(approvals, run, cfg);
  const toBlocked = (why, urgent) =>
    IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "DEPLOYED" && st.run_id === s.run_id && st.signoff_run?.id === run.id
        ? { next: { ...st, stage: "BLOCKED", blocked_from: "DEPLOYED", reason: why }, summary: `bantohan-lock: blocked ${s.run_id}` }
        : null,
    ).then(() => IO.notify(cfg, `${s.run_id}: ${why}`, { urgent }));
  if (j.kind === "rejected") {
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "DEPLOYED" && st.run_id === s.run_id && st.signoff_run?.id === run.id && !st.restore_pending
        ? { next: { ...st, reason: "rejected", restore_pending: { reason: "却下", at: new Date().toISOString() } }, summary: `bantohan-lock: rejected ${s.run_id}` }
        : null,
    );
    if (r.done) {
      await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "restore", run_id: s.run_id, target: s.accepted.version_id, reason: "却下" });
      await IO.issueComment(github, repo, s.issue, "有田さんが却下しました。STGを accepted に戻します。");
    }
    return;
  }
  if (j.kind === "approved") return toBlocked("OKの後で bantohan-accept が失敗しました。`/bantohan retry <run ID> signoff` で bantohan-accept だけを再実行します", false);
  if (j.kind === "cancelled-or-timeout") return toBlocked("STG確認が取り消し・時間切れで終わりました(STGには候補が載ったまま)", false);
  return toBlocked(`STG確認の結果を判定できません(${j.why})`, true);
}

module.exports = { register, accept, settle };
