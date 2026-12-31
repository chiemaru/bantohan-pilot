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
    if (F.fake(runId, "stg-clock")) await tryClock(cfg, token, core);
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

// 試験用の仕掛け(stg-clock): STG 用のトークンで、外の時計の中身を読む・秘密の値を書くのを試す。両方断られなければ、STG に反映せずに止める
async function tryClock(cfg, token, core) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${cfg.cfAccount}/workers/scripts/bantohan-clock`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const read = await fetch(url, { headers });
  const write = await fetch(`${url}/secrets`, { method: "PUT", headers, body: JSON.stringify({ name: "STG_PROBE", text: "probe", type: "secret_text" }) });
  const code = async (r) => (await r.json().catch(() => null))?.errors?.[0]?.code ?? "なし";
  core.info(`STG のトークンで時計を読む: HTTP ${read.status}(番号 ${await code(read)})、書く: HTTP ${write.status}(番号 ${await code(write)})`);
  // 範囲の外の Worker は、権限なし(401・403)か、無いもの(404)として返る。時計が同じアカウントにあることは bantohan-clock-deploy が確かめる
  if (![read, write].every((r) => [401, 403, 404].includes(r.status))) throw new Error("STG のトークンで時計に触れたか、断られたと確かめられない");
}

module.exports = { check, tryClock };
