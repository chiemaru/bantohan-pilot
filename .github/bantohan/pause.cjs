// 番頭はんの停止スイッチ(BANTOHAN_PAUSED)を変える(bantohan-pause / bantohan-resume)。
// 止めるのは安全なので命令 /bantohan pause で誰でも(Dots・Shin)。動かし始めるのは Shin の承認1回だけ。
// 守るファイル。actions/github-script の中から require して使う。外部の依存関係は使わない。
"use strict";

const IO = require("./io.cjs");
const PM = require("./protected-merge.cjs");

// ---------- 判定(副作用なし、単体テストあり) ----------

// Slack とログに出す理由。1行・100文字まで、Slack の特殊な書き方(<!channel> など)に使う記号は落とす
function cleanReason(s) {
  return String(s ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>&*_~`|]/g, "")
    .trim()
    .slice(0, 100);
}

// 再開してよいか。返り値は再開しない理由の一覧(空なら再開してよい)
function resumeCheck({ rulesets, names, busyMerge }) {
  const why = [];
  for (const n of names) {
    const r = rulesets.find((x) => x.name === n);
    if (!r) why.push(`ルールセット ${n} が無い`);
    else if (r.enforcement !== "active") why.push(`ルールセット ${n} が有効になっていない(${r.enforcement})。守りが外れたまま動かさない`);
  }
  if (busyMerge.length) why.push(`守るファイルのマージが終わらない: ${busyMerge.join(", ")}`);
  return why;
}

// 再開を頼んだ後に出た停止の実行(後から出た停止が勝つ。承認済みの古い再開で新しい停止を消さない)
function newerPauses(pauseRuns, resumeCreatedAt) {
  const t = Date.parse(resumeCreatedAt);
  return (pauseRuns ?? []).filter((r) => Date.parse(r.created_at) > t).map((r) => `bantohan-pause#${r.id}`);
}

// ---------- GitHub とのやりとり ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getPaused(github, repo) {
  const r = await github.rest.actions.getRepoVariable({ ...repo, name: "BANTOHAN_PAUSED" });
  return String(r.data.value).toLowerCase() === "true";
}

async function setPaused(github, repo, value) {
  await github.rest.actions.updateRepoVariable({ ...repo, name: "BANTOHAN_PAUSED", value: value ? "true" : "false" });
}

// 動いている守るファイルのマージ。終わると停止スイッチを「始める前の値」に戻すので、その間に変えた値は上書きされる
async function busyMerges(github, repo) {
  const runs = await IO.listRuns(github, repo, "bantohan-protected-merge.yml", { status: "in_progress" });
  return runs.map((r) => `bantohan-protected-merge#${r.id}`);
}

async function waitMerges(github, repo, { tries = 32, ms = 15000 } = {}) {
  for (let i = 0; ; i++) {
    const b = await busyMerges(github, repo);
    if (!b.length || i >= tries) return b;
    console.log(`守るファイルのマージが終わるのを待っています: ${b.join(", ")}`);
    await sleep(ms);
  }
}

function who() {
  const by = String(process.env.REQUESTED_BY || "").replace(/[^A-Za-z0-9\-\[\]]/g, "").slice(0, 40) || "不明";
  const reason = cleanReason(process.env.REASON);
  return { by, reason, text: `${by}${reason ? `、理由: ${reason}` : ""}` };
}

// ---------- 本体 ----------

async function pause({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const w = who();
  const before = await getPaused(github, repo);
  await setPaused(github, repo, true);
  // 守るファイルのマージ中なら、終わったあと(元の値に戻された後)にもう一度止める。
  // マージのジョブは最長15分(後片付けも同じジョブの中)なので、それより長く待つ。待ちきれなければ成功と言わない
  const left = await waitMerges(github, repo, { tries: 80 });
  await setPaused(github, repo, true);
  if (left.length) {
    const msg = `停止を書きましたが、守るファイルのマージ(${left.join(", ")})が20分たっても終わらず、終わるときに停止が外れるおそれがあります。マージが終わったら もう一度 /bantohan pause を書いてください(${w.text}) ${runUrl}`;
    await IO.notify(cfg, msg, { urgent: true });
    core.setFailed(msg);
    return;
  }
  if (!(await getPaused(github, repo))) {
    const msg = `停止できていません(BANTOHAN_PAUSED が true になっていない)。手で止めてください(${w.text}) ${runUrl}`;
    await IO.notify(cfg, msg, { urgent: true });
    core.setFailed(msg);
    return;
  }
  const msg = `${before ? "もともと停止中です(停止のまま)" : "番頭はんを停止しました"}(${w.text})。新しい開始・マージ・STG反映をしません。再開は \`/bantohan resume\` → 有田さんの承認1回です ${runUrl}`;
  await IO.notify(cfg, msg);
  await core.summary.addRaw(`${msg}\n`).write();
}

// 承認待ちに入る前の知らせ(承認ボタンの場所を伝える)
async function requestResume({ github, context }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const w = who();
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  await IO.notify(cfg, `再開の承認待ちです(依頼 ${w.text})。有田さんはこのページの「Review deployments」→ protected-merge にチェック →「Approve and deploy」: ${runUrl}`);
}

async function resume({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const w = who();
  if (!(await getPaused(github, repo))) {
    const msg = `番頭はんはもう動いています(BANTOHAN_PAUSED は false)。何も変えていません ${runUrl}`;
    await IO.notify(cfg, msg);
    await core.summary.addRaw(`${msg}\n`).write();
    return;
  }
  const busyMerge = await waitMerges(github, repo);
  const why = resumeCheck({ rulesets: await PM.listRulesets(github, repo), names: PM.rulesetNames(), busyMerge });
  if (why.length) {
    const msg = `再開しませんでした。停止のままです: ${why.join(" / ")} ${runUrl}`;
    await IO.notify(cfg, msg, { urgent: true });
    core.setFailed(msg);
    return;
  }
  const created = (await github.rest.actions.getWorkflowRun({ ...repo, run_id: context.runId })).data.created_at;
  const pausesAfter = async () => newerPauses(await IO.listRuns(github, repo, "bantohan-pause.yml"), created);
  let newer = await pausesAfter();
  if (!newer.length) {
    await setPaused(github, repo, false);
    // 書いている間に出た停止も勝たせる(停止の実行は始めに true を書くので、この後に始まったものは自分で止める)
    newer = await pausesAfter();
    if (newer.length) await setPaused(github, repo, true);
  }
  if (newer.length) {
    const msg = `再開を頼んだ後に停止の依頼があったので、再開しませんでした。停止のままです: ${newer.join(", ")} ${runUrl}`;
    await IO.notify(cfg, msg);
    core.setFailed(msg);
    return;
  }
  if (await getPaused(github, repo)) {
    const msg = `再開できていません(BANTOHAN_PAUSED が true のまま) ${runUrl}`;
    await IO.notify(cfg, msg, { urgent: true });
    core.setFailed(msg);
    return;
  }
  const msg = `番頭はんを再開しました(依頼 ${w.text}、有田さん承認)。 ${runUrl}`;
  await IO.notify(cfg, msg);
  await core.summary.addRaw(`${msg}\n`).write();
}

module.exports = { cleanReason, resumeCheck, newerPauses, pause, requestResume, resume };
