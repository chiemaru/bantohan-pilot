// 自動復旧の共通の関門。自動のやり直し・頼み直し・合図の見回り・時計の置き直しは、動かす前に必ずここを通る。守るファイル。
// 変数 BANTOHAN_RECOVERY: 空 = 全部しない / run ID = 試験(やり直しはその run だけ) / on = 有田さんが採用した後の通常運用。
"use strict";

const R = require("./rules.cjs");
const IO = require("./io.cjs");

// 動かしてはいけない理由を返す(空なら動かしてよい)。runId を渡すと、その run の今のロックとも照合する。
// 確かめられないことも「動かしてはいけない理由」に数える
async function refuse({ github, repo, cfg, runId = null, stage = null }) {
  if (!cfg.recovery) return ["自動復旧は無効"];
  if (runId && cfg.recovery !== "on" && cfg.recovery !== runId) return ["試験の対象ではない"];
  if (cfg.paused) return ["停止中"];
  try {
    const why = await IO.verifyRules(github, repo, cfg, process.env.BANTOHAN_APP_ID);
    if (why.length) return [`main のルールが設計と違う: ${why.join(" / ")}`];
    if (!runId) return [];
    const s = (await IO.readLock(github, repo))?.state;
    if (s?.run_id !== runId || s.restore_pending || s.stage !== stage) return ["ロックの状態が変わった"];
    return [];
  } catch (e) {
    return [`状態を確かめられない: ${e.message}`];
  }
}

// 起動の要求が GitHub に断られた(=動いていない)と言い切れるか。応答なしと 5xx は、動いたかもしれない
const surelyNotStarted = (e) => e.status >= 400 && e.status < 500;

// 変数の値を読む。決めた形でなければ無効とする
function parseMode(v) {
  const s = String(v ?? "").trim();
  return s === "on" || R.RE.runId.test(s) ? s : "";
}

module.exports = { refuse, surelyNotStarted, parseMode };
