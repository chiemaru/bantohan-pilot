// bantohan-watchdog: 読むだけ。書き込みも起動もしない(書くのは Slack と、Slack に送れないときの知らせの Issue だけ。復旧は bantohan-gate が行う)。守るファイル。
"use strict";

const R = require("./rules.cjs");
const IO = require("./io.cjs");
const N = require("./notice.cjs");

const HOUR = 3600 * 1000;

async function watch({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const alerts = [];
  const lock = await IO.readLock(github, repo);
  if (!lock) {
    alerts.push("ロック用ブランチが無い(準備の /bantohan init が未実施)");
  } else {
    const s = lock.state;
    const age = Date.now() - Date.parse(s.at);
    if (s.stage !== "FREE" && Date.now() - Date.parse(s.evidence?.started_at ?? s.at) > 4 * HOUR && age > 4 * HOUR) {
      alerts.push(`ロックが4時間以上 ${s.stage} のまま(${s.run_id})`);
    }
    if (s.stage === "BLOCKED") alerts.push(`${s.run_id} が止まっています: ${s.reason}`);
    if (s.restore_pending && age > 30 * 60 * 1000) alerts.push(`STGを戻す予定が30分以上残っている(${s.restore_pending.reason})`);
    if (s.stage === "PR_OPEN" && s.gate_wait_since && Date.now() - Date.parse(s.gate_wait_since) > 30 * 60 * 1000) {
      alerts.push("bantohan-gate の待ちが30分を超えた");
    }
    if (s.stage === "DEPLOYED" && s.signoff_run && Date.now() - Date.parse(s.signoff_run.at) > 24 * HOUR) {
      alerts.push(`STG確認待ちが24時間を超えています(${s.jira}、${cfg.stgUrl})`);
    }
    try {
      const { active } = await IO.cfDeployments(cfg);
      if (s.stage === "FREE" && s.accepted && !R.deploysOnly(active, s.accepted.version_id)) {
        alerts.push("ロックは FREE なのに、STGの稼働中が accepted と違う(外からの変更の疑い)");
      }
    } catch (e) {
      alerts.push(`Cloudflareの状態を読めない: ${e.message}`);
    }
  }
  try {
    const why = await IO.verifyRules(github, repo, cfg, process.env.BANTOHAN_APP_ID);
    if (why.length) alerts.push(`mainのルールが設計と違う: ${why.join(" / ")}`);
  } catch (e) {
    alerts.push(`ルールを読めない: ${e.message}`);
  }
  if (cfg.paused) alerts.push("BANTOHAN_PAUSED が true(番頭はんは停止中)");
  // Dots の最後の /bantohan check
  const issues = await github.rest.issues.listForRepo({ ...repo, labels: "bantohan-control", state: "open", per_page: 5 });
  const ctl = issues.data.find((i) => !i.pull_request);
  // 外の時計を使っている間は、Dots の停止は時計が1回だけ知らせる
  if (ctl && cfg.recovery && process.env.BANTOHAN_CLOCK_URL) core.info("Dots の見回りは外の時計が見ている");
  else if (ctl) {
    const comments = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: ctl.number, since: new Date(Date.now() - 2 * HOUR).toISOString(), per_page: 100 });
    if (!comments.some((c) => c.user?.login === cfg.dotsLogin && c.body.trim() === "/bantohan check")) alerts.push("Dotsの /bantohan check が2時間以上ありません");
  } else {
    alerts.push("制御用Issue(ラベル bantohan-control)が無い");
  }
  // 異常が無いときの朝の報告は「息してまっか？」(bantohan-heartbeat)にまとめた
  if (alerts.length) await IO.notify(cfg, `見張り役の報告:\n- ${alerts.join("\n- ")}`);
  // Slack に届かなかった知らせの送り直し。失敗しても見張りの結果は変えない
  if (cfg.recovery && cfg.slackWebhook) await N.resend({ github, repo }, cfg.slackWebhook).catch((e) => console.log(`知らせの送り直しに失敗: ${e.message}`));
  core.setOutput("alerts", String(alerts.length));
  core.summary.addHeading("番頭はん 見張り役").addList(alerts.length ? alerts : ["異常なし"]);
  await core.summary.write();
}

module.exports = { watch };
