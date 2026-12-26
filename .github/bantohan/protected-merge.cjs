// 守るファイルを含むPRを、Shinの承認1回でマージする(bantohan-protected-merge)。
// 専用 App bantohan-protected-merge の鍵はこのワークフローと再開(bantohan-resume)専用。他の用途には使わない。
// 守るファイル。actions/github-script の中から require して使う。外部の依存関係は使わない。
//
// 流れ: 事前確認(ロックFREE・実行なし・PRのHEADが指定どおり・ルールセット有効)
//   → BANTOHAN_PAUSED=true → 動いている実行が終わるのを待つ → ルールセット2つを無効
//   → HEADを指定してスカッシュマージ → (成否にかかわらず)ルールセットを有効・PAUSEDを元の値へ
//   → 読み直して確かめる → Slack と PR に結果を書く。戻せなかったら緊急通知。
"use strict";

const IO = require("./io.cjs");
const R = require("./rules.cjs");

const DEFAULT_RULESETS = ["main-protect", "main-update-restrict"];
// 番頭はんの流れを動かす実行。これらが動いている間はマージしない
const BUSY_WORKFLOWS = [
  "bantohan-command.yml",
  "bantohan-claude.yml",
  "bantohan-deploy.yml",
  "bantohan-signoff.yml",
  "bantohan-settle.yml",
  "bantohan-gate.yml",
];

// ---------- 判定(副作用なし、単体テストあり) ----------

function rulesetNames(env = process.env) {
  const v = String(env.BANTOHAN_PM_RULESETS || "").trim();
  return v ? v.split(",").map((x) => x.trim()).filter(Boolean) : DEFAULT_RULESETS;
}

// 事前確認。返り値はマージしない理由の一覧(空ならマージへ進んでよい)
function preflight({ lock, busy, pr, files, sha, repo, rulesets, names }) {
  const why = [];
  if (!/^[0-9a-f]{40}$/.test(String(sha ?? ""))) why.push("HEAD の SHA が40桁の16進数ではない");
  if (!lock) why.push("ロックが読めない");
  else if (lock.state?.stage !== "FREE") why.push(`ロックが FREE ではない(${lock.state?.stage} ${lock.state?.run_id ?? ""})`);
  if (busy.length) why.push(`動いている実行がある: ${busy.join(", ")}`);
  if (!pr) why.push("PR が見つからない");
  else {
    if (pr.state !== "open") why.push("PR が開いていない");
    if (pr.base?.ref !== "main") why.push("PR のマージ先が main ではない");
    if (pr.head?.repo?.full_name !== `${repo.owner}/${repo.repo}`) why.push("PR がこのリポジトリのブランチからではない(フォーク)");
    if (pr.head?.sha !== sha) why.push(`PR の HEAD が指定と違う(今 ${String(pr.head?.sha).slice(0, 7)}、指定 ${String(sha).slice(0, 7)})。承認後に変わった可能性`);
    if (pr.draft) why.push("PR が下書き");
    if (pr.mergeable === false) why.push("PR が main と衝突している");
    // 用途はこれだけ: 守るファイルを含まない PR は通常の流れ(bantohan-gate)でマージする
    const prot = (files ?? []).filter((f) => R.isProtectedPath(f.filename) || (f.previous_filename && R.isProtectedPath(f.previous_filename)));
    if (!prot.length) why.push("守るファイルを含まない PR(通常の流れでマージする)");
  }
  for (const n of names) {
    const r = rulesets.find((x) => x.name === n);
    if (!r) why.push(`ルールセット ${n} が無い`);
    else if (r.enforcement !== "active") why.push(`ルールセット ${n} が最初から有効になっていない(${r.enforcement})`);
  }
  return why;
}

// 後片付けが済んだか。返り値は戻っていない項目の一覧
function restoredCheck({ rulesets, names, paused, wantPaused }) {
  const why = [];
  for (const n of names) {
    const r = rulesets.find((x) => x.name === n);
    if (!r || r.enforcement !== "active") why.push(`ルールセット ${n} が有効に戻っていない(${r?.enforcement ?? "見つからない"})`);
  }
  if (String(paused).toLowerCase() !== String(wantPaused).toLowerCase()) why.push(`BANTOHAN_PAUSED が ${paused}(${wantPaused} に戻すはず)`);
  return why;
}

// ---------- GitHub とのやりとり ----------

async function listRulesets(github, repo) {
  const r = await github.request("GET /repos/{owner}/{repo}/rulesets", { ...repo, per_page: 100 });
  return r.data.map((x) => ({ id: x.id, name: x.name, enforcement: x.enforcement }));
}

async function setRuleset(github, repo, id, enforcement) {
  await github.request("PUT /repos/{owner}/{repo}/rulesets/{ruleset_id}", { ...repo, ruleset_id: id, enforcement });
}

async function getPaused(github, repo) {
  const r = await github.rest.actions.getRepoVariable({ ...repo, name: "BANTOHAN_PAUSED" });
  return String(r.data.value).toLowerCase() === "true" ? "true" : "false";
}

async function setPaused(github, repo, value) {
  await github.rest.actions.updateRepoVariable({ ...repo, name: "BANTOHAN_PAUSED", value: String(value) });
}

async function busyRuns(github, repo, selfRunId) {
  const out = [];
  for (const f of BUSY_WORKFLOWS) {
    const runs = await IO.listRuns(github, repo, f);
    for (const r of runs) if (r.status !== "completed" && r.id !== selfRunId) out.push(`${f.replace(/\.yml$/, "")}#${r.id}`);
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 本体 ----------

async function run({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const names = rulesetNames();
  const prNumber = Number(process.env.PR_NUMBER);
  const sha = String(process.env.HEAD_SHA || "").trim().toLowerCase();
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const done = (text) => core.summary.addRaw(`${text}\n`).write();

  const [lock, pr, rulesets, pausedBefore] = await Promise.all([
    IO.readLock(github, repo),
    github.rest.pulls.get({ ...repo, pull_number: prNumber }).then((r) => r.data).catch(() => null),
    listRulesets(github, repo),
    getPaused(github, repo),
  ]);
  const busy = await busyRuns(github, repo, context.runId);
  const files = pr ? await github.paginate(github.rest.pulls.listFiles, { ...repo, pull_number: prNumber, per_page: 100 }) : [];
  const why = preflight({ lock, busy, pr, files, sha, repo, rulesets, names });
  core.setOutput("paused_before", pausedBefore);
  if (why.length) {
    const msg = `守るファイルのマージ(PR #${prNumber})を始めませんでした。何も変えていません: ${why.join(" / ")} ${runUrl}`;
    await IO.notify(cfg, msg);
    await done(msg);
    core.setFailed(msg);
    return;
  }

  let merged = null;
  let failure = null;
  // ここから先は設定を変える。後始末の段はこの印があるときだけ動く(事前確認で断ったときは何も触らない)
  core.setOutput("started", "true");
  try {
    await setPaused(github, repo, "true");
    // 止める前に始まった実行が終わるのを待つ(最大5分)
    for (let i = 0; ; i++) {
      const b = await busyRuns(github, repo, context.runId);
      if (!b.length) break;
      if (i >= 20) throw new Error(`止めても実行が終わらない: ${b.join(", ")}`);
      await sleep(15000);
    }
    const again = await IO.readLock(github, repo);
    if (again?.state?.stage !== "FREE") throw new Error(`止めている間にロックが FREE でなくなった(${again?.state?.stage})`);

    for (const n of names) await setRuleset(github, repo, rulesets.find((x) => x.name === n).id, "disabled");

    // 直前にもう一度 HEAD を確かめ、SHA を指定してマージ(違えば GitHub が断る)
    for (let i = 0; ; i++) {
      const now = (await github.rest.pulls.get({ ...repo, pull_number: prNumber })).data;
      if (now.head.sha !== sha) throw new Error(`PR の HEAD が変わった(今 ${now.head.sha.slice(0, 7)})`);
      if (now.base.ref !== "main" || now.state !== "open") throw new Error(`PR のマージ先か状態が変わった(${now.base.ref}、${now.state})`);
      try {
        const r = await github.rest.pulls.merge({ ...repo, pull_number: prNumber, sha, merge_method: "squash" });
        merged = r.data.sha;
        break;
      } catch (e) {
        // ルールセットの変更が効くまでの短い遅れに備えて数回だけやり直す
        if (i >= 4 || ![405, 409].includes(e.status)) throw e;
        await sleep(5000);
      }
    }
  } catch (e) {
    failure = e.message;
  } finally {
    await restore({ github, repo, cfg, core, names, rulesets, pausedBefore, runUrl, prNumber });
  }

  if (merged) {
    const msg = `守るファイルの PR #${prNumber} をマージしました(${merged.slice(0, 7)})。ルールセットと停止スイッチは元に戻しました。 ${runUrl}`;
    await IO.notify(cfg, msg);
    await IO.issueComment(github, repo, prNumber, `${msg}\n\n---\n_番頭はん bantohan-protected-merge_`);
    await done(msg);
  } else {
    const msg = `守るファイルの PR #${prNumber} をマージできませんでした: ${failure}。ルールセットと停止スイッチは元に戻しました。 ${runUrl}`;
    await IO.notify(cfg, msg);
    await done(msg);
    core.setFailed(msg);
  }
}

// 成否にかかわらず元に戻す。2回目に呼ばれても同じ結果になる(後始末の段からも呼ぶ)
async function restore({ github, repo, cfg, core, names, rulesets, pausedBefore, runUrl, prNumber }) {
  const errors = [];
  if (!rulesets) {
    try {
      rulesets = await listRulesets(github, repo);
    } catch (e) {
      rulesets = [];
      errors.push(`ルールセットの一覧を読めない: ${e.message}`);
    }
  }
  for (const n of names) {
    const r = rulesets.find((x) => x.name === n);
    if (!r) continue;
    try {
      await setRuleset(github, repo, r.id, "active");
    } catch (e) {
      errors.push(`${n}: ${e.message}`);
    }
  }
  try {
    await setPaused(github, repo, pausedBefore);
  } catch (e) {
    errors.push(`BANTOHAN_PAUSED: ${e.message}`);
  }
  let why = [];
  try {
    why = restoredCheck({ rulesets: await listRulesets(github, repo), names, paused: await getPaused(github, repo), wantPaused: pausedBefore });
  } catch (e) {
    // 読み直せないときも、戻せたか分からないので緊急通知する
    why = [`戻ったか読み直せない: ${e.message}`];
  }
  if (why.length || errors.length) {
    const msg = `守るファイルのマージ(PR #${prNumber ?? "?"})の後、設定を元に戻せていません。手で戻してください: ${[...why, ...errors].join(" / ")} ${runUrl}`;
    await IO.notify(cfg, msg, { urgent: true });
    throw new Error(msg);
  }
  console.log("ルールセットと BANTOHAN_PAUSED を元に戻したことを確かめました");
}

// 後始末の段(前の段が途中で落ちた・取り消されたとき)
async function cleanup({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const pausedBefore = process.env.PAUSED_BEFORE === "true" ? "true" : "false";
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  await restore({ github, repo, cfg, core, names: rulesetNames(), pausedBefore, runUrl, prNumber: Number(process.env.PR_NUMBER) });
}

module.exports = { DEFAULT_RULESETS, BUSY_WORKFLOWS, rulesetNames, preflight, restoredCheck, listRulesets, run, restore, cleanup };
