// bantohan-deploy の stg ジョブの「確認の手順」。書き込みの前にロックとSTGの状態を読み直す。守るファイル。
// ここでは書き込まない。書き込みはワークフローの write 手順(版を固定した wrangler / curl)だけが行う。
"use strict";

const R = require("./rules.cjs");
const IO = require("./io.cjs");
const F = require("./faults.cjs");

async function check({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const mode = process.env.MODE;
  const runId = process.env.RUN_ID;
  const target = process.env.TARGET;
  const me = IO.thisRun(context);
  const lock = await IO.readLock(github, repo);
  const s = lock?.state;
  const decide = (d, why) => {
    core.info(`確認の結果: ${d}${why ? `(${why})` : ""}`);
    core.setOutput("decision", d);
  };
  if (!s) return decide("stop", "ロックが無い");

  if (mode === "deploy") {
    const o = R.checkOrder(s, { runId, runRef: { field: "deploy_run", ...me }, stages: ["DEPLOYING"] }, false);
    if (!o.ok) return decide("stop", o.why);
    if (s.merge_sha !== target) return decide("stop", "マージSHAが記録と違う");
    const a = R.annotationFor(runId, target);
    core.setOutput("tag", a.tag);
    core.setOutput("message", a.message);
    // 試験用の仕掛け(F-10): 書き込まずに「書き込み失敗」と報告する
    if (F.fake(runId, "deploy-write")) return decide("failure", "試験用の仕掛け: 書き込まずに失敗と報告する");
    return decide("write");
  }

  // 戻す
  if (s.run_id !== runId || !s.restore_pending || s.restore_run?.id !== me.id || s.restore_run?.attempt !== me.attempt) {
    return decide("stop", "restore_run がこの実行ではない");
  }
  if (s.accepted?.version_id !== target) return decide("stop", "戻し先が accepted と違う");
  let dep;
  try {
    dep = await IO.cfDeployments(cfg, token);
  } catch (e) {
    return decide("blocked", `STGの状態を読めない: ${e.message}`);
  }
  if (R.deploysOnly(dep.active, target)) return decide("skip", "accepted がすでに100%配信されている");
  const since = Date.parse(s.restore_pending.at);
  const unknown = dep.history.filter((d) => Date.parse(d.created_on) > since && !R.deploysOnly(d, target));
  if (unknown.length) return decide("blocked", `戻す予定の後に知らないデプロイがある(${unknown.map((d) => d.id).join(", ")})`);
  return decide("write");
}

module.exports = { check };
