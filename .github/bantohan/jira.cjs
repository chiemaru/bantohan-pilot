// Jira の状態合わせ(段階2 M-4)。ロックの段階を、番頭はん本体が Jira の状態・ラベル・コメントに書く。
// Dots の見回りの「Jira の合わせ方」と同じ表。Dots の見回りは予備として残る(同じ印のコメントがあれば何もしない)。
// 変数 BANTOHAN_JIRA_WRITE が true のときだけ書く(番頭はん用アカウントの書き込みトークンに替えてから有効にする)。
// 守るファイル。actions/github-script の中から require して使う。外部の依存関係は使わない。
"use strict";

const IO = require("./io.cjs");

const KEY = /^[A-Z][A-Z0-9]{0,9}-[1-9][0-9]{0,5}$/;
const IN_PROGRESS = ["STARTED", "PR_OPEN", "MERGED", "DEPLOYING", "DEPLOYED"];
const STAGE_TEXT = {
  STARTED: "番頭はんが実装を始めました",
  PR_OPEN: "PR を作りました。テストと Codex のレビュー中です",
  MERGED: "マージしました。STG に反映します",
  DEPLOYING: "STG に反映しています",
  DEPLOYED: "STG に反映しました。STG 確認待ちです",
};

// ---------- 判定(副作用なし、単体テストあり) ----------

function keyOf(s) {
  const k = s.jira ?? String(s.last_run_id ?? "").replace(/-r[0-9]+$/, "");
  return KEY.test(k) ? k : null;
}

// ロックから、Jira にしてほしいことを1つ決める。何もしないときは null。
// marker はコメントの頭に付ける印。同じ印のコメントがあれば、もう合わせ済みとして何もしない
// (人が後から Jira を直しても、同じ段階で上書きし直さない)
function plan(s, ownerLogin) {
  if (!s) return null;
  const key = keyOf(s);
  if (!key) return null;
  if (IN_PROGRESS.includes(s.stage)) {
    return { key, marker: `[番頭はん] ${s.run_id} ${s.stage}`, status: "進行中", add: [], remove: [], text: STAGE_TEXT[s.stage] };
  }
  if (s.stage === "BLOCKED") {
    return { key, marker: `[番頭はん] ${s.run_id} BLOCKED`, status: "進行中", add: ["bantohan-blocked"], remove: [], text: `止まりました(${s.reason ?? "理由不明"})。自動では進めません` };
  }
  if (s.stage !== "FREE" || !s.last_run_id) return null;
  const marker = `[番頭はん] ${s.last_run_id} ${s.reason}`;
  switch (s.reason) {
    case "accepted":
      if (s.accepted?.approved_by !== ownerLogin) return null;
      return { key, marker, status: "完了", add: [], remove: ["bantohan-blocked"], text: "STG 確認で OK になりました。完了です" };
    case "rejected":
      return { key, marker, status: "未着手", add: [], remove: ["ai-ready"], text: "有田さんが STG で却下。STG は前の版に戻した。main には変更が残っている" };
    case "release":
      return { key, marker, status: "未着手", add: [], remove: ["ai-ready"], text: "release で終了" };
    case "auto-release":
      return { key, marker, status: "未着手", add: ["bantohan-blocked"], remove: ["ai-ready"], text: `番頭はんが自動で終了。止まった理由: ${s.release_why ?? "不明"}` };
    default:
      return null;
  }
}

// ロックの履歴(新しい順のコミット)から、まだ合わせるべき終わった実行のコミットを選ぶ(古い順)。
// 次の start で今のロックが書き換わっても、前の実行の終わりを取りこぼさないため。
// 有効にした直後に古いチケットを書き換えないよう、maxAgeMs より古いものは見ない
function terminalCommits(commits, now, maxAgeMs = 24 * 3600 * 1000) {
  return (commits ?? [])
    .filter((c) => /^FREE /m.test(c.commit?.message ?? "") && !/^bantohan-lock: init/.test(c.commit?.message ?? ""))
    .filter((c) => now - Date.parse(c.commit?.committer?.date ?? 0) <= maxAgeMs)
    .map((c) => c.sha)
    .reverse();
}

// 同じチケットについては一番新しい予定だけを残す(古い実行のやり直しで、新しい実行の状態を戻さない)。plans は古い順
function latestPerKey(plans) {
  const m = new Map();
  for (const p of plans) if (p) m.set(p.key, p);
  return [...m.values()];
}

// ADF のコメント本文に印が含まれるか
function hasMarker(comments, marker) {
  return (comments ?? []).some((c) => JSON.stringify(c.body ?? "").includes(marker));
}

// ---------- Jira とのやりとり ----------

function jiraFetch(path, opts = {}) {
  const base = process.env.JIRA_BASE_URL;
  const auth = Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString("base64");
  return fetch(`${base}/rest/api/3/${path}`, {
    ...opts,
    headers: { authorization: `Basic ${auth}`, accept: "application/json", "content-type": "application/json", ...(opts.headers ?? {}) },
  });
}

async function must(res, what) {
  if (!res.ok) throw new Error(`Jira ${what}: HTTP ${res.status}`);
  return res.status === 204 ? null : res.json();
}

async function apply(p) {
  const k = encodeURIComponent(p.key);
  // コメントは全ページを見る(印より新しいコメントが多くても見落とさない)
  for (let startAt = 0; ; ) {
    const page = await must(await jiraFetch(`issue/${k}/comment?startAt=${startAt}&maxResults=100`), "コメントの読み取り");
    if (hasMarker(page.comments, p.marker)) return false;
    startAt += page.comments?.length ?? 0;
    if (!page.comments?.length || startAt >= (page.total ?? 0)) break;
  }
  const issue = await must(await jiraFetch(`issue/${k}?fields=status,labels`), "チケットの読み取り");
  if (issue.fields?.status?.name !== p.status) {
    const t = (await must(await jiraFetch(`issue/${k}/transitions`), "遷移の読み取り")).transitions.find((x) => x.to?.name === p.status);
    if (!t) throw new Error(`Jira ${p.key}: 「${p.status}」へ移す遷移が無い`);
    await must(await jiraFetch(`issue/${k}/transitions`, { method: "POST", body: JSON.stringify({ transition: { id: t.id } }) }), "状態の変更");
  }
  const labels = issue.fields?.labels ?? [];
  const ops = [...p.add.filter((l) => !labels.includes(l)).map((l) => ({ add: l })), ...p.remove.filter((l) => labels.includes(l)).map((l) => ({ remove: l }))];
  if (ops.length) await must(await jiraFetch(`issue/${k}`, { method: "PUT", body: JSON.stringify({ update: { labels: ops } }) }), "ラベルの変更");
  // 印のコメントは最後に書く(途中で失敗したら次の判定でやり直す)
  const body = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: `${p.marker}: ${p.text}` }] }] };
  await must(await jiraFetch(`issue/${k}/comment`, { method: "POST", body: JSON.stringify({ body }) }), "コメントの書き込み");
  return true;
}

// ---------- 本体 ----------

async function sync({ github, context, core }) {
  const repo = context.repo;
  const cfg = IO.cfgFor(github, context.repo);
  const plans = [];
  // 直近の履歴にある「終わった実行」(古い順)→ 今のロック、の順に合わせる
  const commits = (await github.rest.repos.listCommits({ ...repo, sha: IO.LOCK_BRANCH, per_page: 30 })).data;
  for (const sha of terminalCommits(commits, Date.now())) {
    const f = await github.rest.repos.getContent({ ...repo, path: "lock.json", ref: sha });
    plans.push(plan(JSON.parse(Buffer.from(f.data.content, "base64").toString("utf8")), cfg.ownerLogin));
  }
  const lock = await IO.readLock(github, repo);
  plans.push(plan(lock?.state, cfg.ownerLogin));
  for (const p of latestPerKey(plans)) {
    try {
      const done = await apply(p);
      core.info(done ? `Jira ${p.key} を「${p.status}」に合わせました(${p.marker})` : `Jira ${p.key} は合わせ済み(${p.marker})`);
    } catch (e) {
      // 書けなくても番頭はんの流れは止めない(Dots の見回りが予備)。印を書く前に失敗したので、次の判定でやり直す
      await IO.notify(cfg, `Jira ${p.key} の状態合わせに失敗しました(次の判定でやり直します): ${e.message}`);
    }
  }
}

module.exports = { keyOf, plan, hasMarker, terminalCommits, latestPerKey, sync };
