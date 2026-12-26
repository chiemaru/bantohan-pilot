// bantohan-deploy の制御ジョブ(デプロイと戻す)。守るファイル。
// STGへの書き込みそのものはワークフローの stg ジョブ(版を固定した wrangler と curl)だけが行う。
"use strict";

const R = require("./rules.cjs");
const IO = require("./io.cjs");
const F = require("./faults.cjs");
const { provenDeployed } = require("./gate.cjs");

function inputs() {
  const mode = process.env.MODE;
  const runId = process.env.RUN_ID;
  const target = process.env.TARGET;
  const reason = process.env.REASON || "";
  if (!["deploy", "restore"].includes(mode)) throw new Error("mode が違う");
  if (!R.RE.runId.test(runId ?? "")) throw new Error("run ID の書式が違う");
  if (mode === "deploy" && !R.RE.sha.test(target ?? "")) throw new Error("マージSHAの書式が違う");
  if (mode === "restore" && !R.RE.uuid.test(target ?? "")) throw new Error("バージョンIDの書式が違う");
  return { mode, runId, target, reason };
}

// 起動したのが bantohan-control であること
function assertDispatcher(context, cfg) {
  const who = context.payload.sender?.login ?? context.actor;
  if (who !== cfg.appLogin) throw new Error(`起動した主体が bantohan-control ではない(${who})`);
}


// stg ジョブの結果。出力が無いときは、手順の記録から「書き込んでいない」か「成否不明」かを判断する
async function writeOutcomeOf(github, repo, me) {
  const o = process.env.WRITE_OUTCOME || "";
  if (o) return o;
  const jobs = await IO.runJobs(github, repo, me.id, me.attempt);
  const k = R.classifyWrite(jobs.find((j) => j.name === "stg"), "write", "write-result");
  return k === "not-started" || k === "checked-only" ? "stop" : "";
}

// ---------- デプロイ ----------
async function deployStart({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  assertDispatcher(context, cfg);
  const { runId, target } = inputs();
  const me = IO.thisRun(context);
  const r = await IO.updateLock(github, repo, IO.evidenceFrom(context), (s) => {
    const o = R.checkOrder(s, { runId, stages: ["MERGED"] }, cfg.paused);
    if (!o.ok || s.merge_sha !== target) return null;
    return { next: { ...s, stage: "DEPLOYING", deploy_run: me, deployed: null }, summary: `bantohan-lock: deploying ${runId}` };
  });
  if (r.done) await F.inject(runId, "deploy-start");
  core.setOutput("ok", r.done ? "true" : "false");
  if (!r.done) core.info(`デプロイを始めない: ${r.why}`);
}

async function deployRecord({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const { runId, target } = inputs();
  const me = IO.thisRun(context);
  const evidence = IO.evidenceFrom(context);
  const lock = await IO.readLock(github, repo);
  const o = R.checkOrder(lock.state, { runId, runRef: { field: "deploy_run", ...me }, stages: ["DEPLOYING"] }, false);
  if (!o.ok) throw new Error(`記録しない: ${o.why}`);
  const writeOutcome = process.env.WRITE_OUTCOME; // success | failure | ""(結果なし)
  if (writeOutcome !== "success") {
    core.setOutput("recorded", "false");
    return; // 失敗の扱いは deployConfirm がまとめて行う
  }
  await F.inject(runId, "deploy-record");
  const { active } = await IO.cfDeployments(cfg);
  const v = active?.versions?.length === 1 ? active.versions[0].version_id : null;
  const ann = v ? R.parseAnnotation(await IO.cfVersion(cfg, v)) : null;
  if (!v || !ann || ann.runId !== runId || ann.mergeSha !== target || !R.deploysOnly(active, v)) {
    await IO.updateLock(github, repo, evidence, (s) =>
      s.stage === "DEPLOYING" && s.run_id === runId && !s.restore_pending
        ? { next: { ...s, restore_pending: { reason: "注記の不一致", at: new Date().toISOString() } }, summary: `bantohan-lock: restore pending ${runId}` }
        : null,
    );
    await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "restore", run_id: runId, target: lock.state.accepted.version_id, reason: "注記の不一致" });
    core.setOutput("recorded", "false");
    return;
  }
  const deployed = { version_id: v, deployment_id: active.id, at: new Date().toISOString() };
  const r = await IO.updateLock(github, repo, evidence, (s) =>
    s.stage === "DEPLOYING" && s.run_id === runId && s.deploy_run?.id === me.id && s.deploy_run?.attempt === me.attempt
      ? { next: { ...s, deployed }, summary: `bantohan-lock: deployed ${runId}` }
      : null,
  );
  core.setOutput("recorded", r.done ? "true" : "false");
  core.setOutput("version_id", v);
  if (r.done) await IO.notify(cfg, `${runId}: STGに書き込みました。受け入れテストをしています`);
}

async function deployConfirm({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const { runId } = inputs();
  const me = IO.thisRun(context);
  const evidence = IO.evidenceFrom(context);
  const lock = await IO.readLock(github, repo);
  const s = lock.state;
  const o = R.checkOrder(s, { runId, runRef: { field: "deploy_run", ...me }, stages: ["DEPLOYING"] }, false);
  if (!o.ok) return core.info(`何もしない: ${o.why}`);
  const writeOutcome = await writeOutcomeOf(github, repo, me);
  if (writeOutcome === "stop") {
    await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "DEPLOYING" && st.run_id === runId ? { next: { ...st, stage: "BLOCKED", blocked_from: "DEPLOYING", reason: "デプロイの書き込み前に止まった(STGは変わっていない)" }, summary: `bantohan-lock: blocked ${runId}` } : null,
    );
    return IO.notify(cfg, `${runId}: デプロイが書き込みの前に止まりました(STGは変わっていない)。/bantohan retry で再試行できます`);
  }
  if (!writeOutcome) {
    // 書き込みの手順が結果を出さずに終わった = 成否不明
    await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "DEPLOYING" && st.run_id === runId ? { next: { ...st, stage: "BLOCKED", blocked_from: "DEPLOYING", reason: "unknown-deploy" }, summary: `bantohan-lock: blocked ${runId}` } : null,
    );
    return IO.notify(cfg, `${runId}: デプロイの成否が不明です。管理者手順で確認してください`, { urgent: true });
  }
  if (writeOutcome === "failure") {
    const { active } = await IO.cfDeployments(cfg);
    if (R.deploysOnly(active, s.accepted?.version_id)) {
      await IO.updateLock(github, repo, evidence, (st) =>
        st.stage === "DEPLOYING" && st.run_id === runId ? { next: { ...st, stage: "BLOCKED", blocked_from: "DEPLOYING", reason: "デプロイ失敗(STGは変わっていない)" }, summary: `bantohan-lock: blocked ${runId}` } : null,
      );
      await IO.issueComment(github, repo, s.issue, "デプロイに失敗しました(STGは変わっていません)。`/bantohan retry` で再試行できます。");
      return IO.notify(cfg, `${runId}: デプロイに失敗しました(STGは変わっていない)`);
    }
  }
  const why = writeOutcome === "success" ? await provenDeployed(github, repo, cfg, s) : ["デプロイが失敗と報告されたが、STGが accepted ではない"];
  if (!why.length) {
    const r = await IO.updateLock(github, repo, evidence, (st) =>
      st.stage === "DEPLOYING" && st.run_id === runId && !st.restore_pending && st.deploy_run?.id === me.id
        ? { next: { ...st, stage: "DEPLOYED", candidate: { ...st.deployed, merge_sha: st.merge_sha } }, summary: `bantohan-lock: deployed ok ${runId}` }
        : null,
    );
    if (r.done) {
      await IO.dispatch(github, repo, "bantohan-signoff.yml", { run_id: runId, version_id: s.deployed.version_id });
      await IO.issueComment(github, repo, s.issue, `STGにデプロイし、受け入れテストに合格しました(バージョン \`${s.deployed.version_id}\`)。STG確認をお願いします。`);
    }
    return;
  }
  const reason = "受け入れ失敗";
  const r = await IO.updateLock(github, repo, evidence, (st) =>
    st.stage === "DEPLOYING" && st.run_id === runId && !st.restore_pending
      ? { next: { ...st, restore_pending: { reason, detail: why.slice(0, 5), at: new Date().toISOString() } }, summary: `bantohan-lock: restore pending ${runId}` }
      : null,
  );
  if (r.done) await IO.dispatch(github, repo, "bantohan-deploy.yml", { mode: "restore", run_id: runId, target: s.accepted.version_id, reason });
  await IO.issueComment(github, repo, s.issue, `受け入れの確認に失敗したため、STGを戻します:\n- ${why.join("\n- ")}`);
}

// ---------- 戻す ----------
async function restoreStart({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  assertDispatcher(context, cfg);
  const { runId, target, reason } = inputs();
  const me = IO.thisRun(context);
  const lock = await IO.readLock(github, repo);
  const s = lock.state;
  if (s.restore_run) {
    // 前の戻す実行が終わっていて、成否不明でないときだけ所有権を移す
    const prev = (await github.rest.actions.getWorkflowRun({ ...repo, run_id: s.restore_run.id })).data;
    if (prev.status !== "completed") return core.setOutput("ok", "false");
    const jobs = await IO.runJobs(github, repo, s.restore_run.id, s.restore_run.attempt);
    const k = R.classifyWrite(jobs.find((j) => j.name === "stg"), "write", "write-result");
    if (k === "unknown" || k === "running") {
      core.setOutput("ok", "false");
      return IO.notify(cfg, `${runId}: 前の戻す処理の成否が不明なため、出し直しません`, { urgent: true });
    }
  }
  const r = await IO.updateLock(github, repo, IO.evidenceFrom(context), (st) => {
    if (st.run_id !== runId || st.stage === "FREE" || !st.restore_pending) return null;
    if (st.restore_pending.reason !== reason) return null;
    if (st.accepted?.version_id !== target) return null;
    if ((st.restore_run?.id ?? null) !== (s.restore_run?.id ?? null)) return null; // 読んだ後に誰かが取った
    return { next: { ...st, restore_run: me }, summary: `bantohan-lock: restoring ${runId}` };
  });
  core.setOutput("ok", r.done ? "true" : "false");
  core.setOutput("merge_sha", r.done ? r.lock.state.accepted.merge_sha ?? "" : "");
}

async function restoreRecord({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const { runId, reason } = inputs();
  const me = IO.thisRun(context);
  const evidence = IO.evidenceFrom(context);
  const lock = await IO.readLock(github, repo);
  const s = lock.state;
  if (s.run_id !== runId || s.restore_pending?.reason !== reason || s.restore_run?.id !== me.id || s.restore_run?.attempt !== me.attempt) {
    return core.info("restore_run がこの実行ではない。何も書かない");
  }
  const writeOutcome = await writeOutcomeOf(github, repo, me); // success | failure | skipped | blocked | stop | ""
  const verifyOk = process.env.VERIFY_RESULT === "success";
  let activeOk = false;
  try {
    activeOk = R.deploysOnly((await IO.cfDeployments(cfg)).active, s.accepted.version_id);
  } catch (e) {
    core.info(e.message);
  }
  if (!writeOutcome) {
    await IO.updateLock(github, repo, evidence, (st) =>
      st.run_id === runId && st.restore_run?.id === me.id ? { next: { ...st, stage: "BLOCKED", blocked_from: st.stage === "BLOCKED" ? st.blocked_from : st.stage, reason: "unknown-restore" }, summary: `bantohan-lock: blocked ${runId}` } : null,
    );
    return IO.notify(cfg, `${runId}: STGを戻す処理の成否が不明です。管理者手順で確認してください`, { urgent: true });
  }
  if ((writeOutcome === "success" || writeOutcome === "skipped") && verifyOk && activeOk) {
    const free = ["却下", "rejected", "release"].includes(reason);
    const closed = await IO.updateLock(github, repo, evidence, (st) => {
      if (st.run_id !== runId || st.restore_run?.id !== me.id || st.restore_pending?.reason !== reason) return null;
      if (free) {
        return {
          next: { ...R.initialState(st.accepted), counts: { ...R.initialState().counts, start_seq: st.counts.start_seq }, last_run_id: runId, reason: reason === "release" ? "release" : "rejected" },
          summary: `bantohan-lock: restored and closed ${runId}`,
        };
      }
      return { next: { ...st, stage: "BLOCKED", blocked_from: st.stage === "BLOCKED" ? st.blocked_from : st.stage, restore_pending: null, restore_run: null, reason: `戻した(${reason})` }, summary: `bantohan-lock: restored ${runId}` };
    });
    await IO.issueComment(github, repo, s.issue, `STGを accepted(\`${s.accepted.version_id}\`)に戻しました(理由: ${reason})。mainのコミットは戻っていません。`);
    if (free && closed.done) await IO.closeRunIssue(github, repo, s.issue, reason);
    return IO.notify(cfg, `${runId}: STGを accepted に戻しました(理由: ${reason})。mainのコミットは戻っていません`);
  }
  await IO.updateLock(github, repo, evidence, (st) =>
    st.run_id === runId && st.restore_run?.id === me.id ? { next: { ...st, stage: "BLOCKED", blocked_from: st.stage === "BLOCKED" ? st.blocked_from : st.stage, reason: `戻す処理の確認に失敗(${writeOutcome})` }, summary: `bantohan-lock: blocked ${runId}` } : null,
  );
  await IO.notify(cfg, `${runId}: STGを戻す処理の確認に失敗しました(書き込み ${writeOutcome}、確認 ${process.env.VERIFY_RESULT}、稼働中が accepted: ${activeOk})`, { urgent: true });
}

module.exports = { deployStart, deployRecord, deployConfirm, restoreStart, restoreRecord, inputs };
