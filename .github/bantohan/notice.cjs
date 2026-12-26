// Slack への知らせと、Slack が使えないときの代わりの知らせ(GitHub の Issue)。守るファイル。
// リポジトリは公開なので、Issue に書くのは「どの処理の知らせが・いつ・届いたか」の決まった文だけ。知らせの中身は書かない。
"use strict";

const TITLE = "Slack に届かなかった知らせ";
const RESENDS = 3; // 1件を送り直す回数の上限
const MARK = "bantohan-notice";

// Slack に送る。混雑(429)と相手側の一時的な失敗(5xx)だけ、1回送り直す。
// 応答が無いときは届いているかもしれないので、送り直さない(e.unknown = true)
async function send(webhook, text, { wait = 3000, retry = true } = {}) {
  for (let i = 0; ; i++) {
    let res;
    try {
      res = await fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(15000) });
    } catch (e) {
      throw Object.assign(new Error(`Slack の応答が無い: ${e.message}`), { unknown: true });
    }
    if (res.ok) return;
    if (!retry || i > 0 || (res.status !== 429 && res.status < 500)) throw new Error(`Slack HTTP ${res.status}`);
    await new Promise((r) => setTimeout(r, wait));
  }
}

function jst(iso) {
  const s = new Date(Date.parse(iso) + 9 * 3600 * 1000).toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, 16)}`;
}

// ---------- 1件の記録(Issue のコメント1つ)。state: failed 届いていない / unknown 結果が不明 / delivered 届いた ----------
const STATE = { failed: "届いていません", unknown: "届いたか分かりません", delivered: "届きました" };

function render(n) {
  return `<!-- ${MARK} ${JSON.stringify(n)} -->\n${jst(n.at)} の「${n.from}」の知らせ: ${STATE[n.state]}${n.tries ? `(送り直し ${n.tries}回)` : ""}${n.url ? `\n${n.url}` : ""}`;
}

function parse(body) {
  const m = String(body ?? "").match(new RegExp(`^<!-- ${MARK} (\\{.*\\}) -->`));
  if (!m) return null;
  try {
    const n = JSON.parse(m[1]);
    return STATE[n.state] && Number.isFinite(Date.parse(n.at)) ? n : null;
  } catch {
    return null;
  }
}

const waiting = (n) => n.state !== "delivered";
const WRITERS = ["github-actions[bot]", "bantohan-control[bot]", "bantohan-protected-merge[bot]"]; // 番頭はんが知らせを書く名義
const isOurs = (x) => WRITERS.includes(x.user?.login);

// 番頭はんが開いた知らせの Issue(古い順)。だれでも同じ題名の Issue を作れるので、番頭はんの名義のものだけを見る
async function openNotices({ github, repo }) {
  const list = await github.paginate(github.rest.issues.listForRepo, { ...repo, state: "open", per_page: 100 });
  return list.filter((i) => !i.pull_request && i.title === TITLE && isOurs(i)).sort((a, b) => a.number - b.number);
}

async function entries({ github, repo }, number) {
  const list = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: number, per_page: 100 });
  return list.filter(isOurs).map((c) => ({ id: c.id, n: parse(c.body) })).filter((x) => x.n);
}

// 送れなかった知らせを1件、Issue に残す。呼びかけ(スマホの GitHub アプリに届く)は、開くときと急ぎのときだけ
async function post({ github, repo }, owner, { from, url = "", unknown = false, urgent = false }) {
  const n = { at: new Date().toISOString(), from, url, state: unknown ? "unknown" : "failed", tries: 0 };
  const add = (number) => github.rest.issues.createComment({ ...repo, issue_number: number, body: `${render(n)}${urgent ? `\n\n@${owner} 急ぎの知らせです。` : ""}` });
  const [open] = await openNotices({ github, repo });
  if (open) return add(open.number);
  const body = `@${owner} Slack に送れなかった知らせがあります。中身は下のリンクの実行の画面で見られます。\n\n番頭はんが見回りのたびに送り直し、全部届いたら自動で閉じます。`;
  const mine = (await github.rest.issues.create({ ...repo, title: TITLE, body })).data.number;
  // 同時に2つの実行が開いたら、古いほうに寄せる
  const [first] = await openNotices({ github, repo });
  if (!first || first.number >= mine) return add(mine);
  await add(first.number);
  await github.rest.issues.update({ ...repo, issue_number: mine, state: "closed", state_reason: "not_planned" });
}

// 届いていない知らせを送り直す(見張り役だけが、1つずつ動かす)。送る前に回数を書くので、途中で落ちても上限を超えない。
// 全部届いたと確かめられたときだけ Issue を閉じる
async function resend({ github, repo }, webhook) {
  for (const issue of await openNotices({ github, repo })) {
    const save = (x) => github.rest.issues.updateComment({ ...repo, comment_id: x.id, body: render(x.n) });
    for (const x of await entries({ github, repo }, issue.number)) {
      if (!waiting(x.n) || x.n.tries >= RESENDS) continue;
      const before = x.n.state;
      x.n = { ...x.n, state: "unknown", tries: x.n.tries + 1 };
      await save(x);
      try {
        await send(webhook, `[番頭はん] ${jst(x.n.at)} に「${x.n.from}」の知らせを Slack に送れませんでした${before === "unknown" ? "(すでに届いているかもしれません)" : ""}。中身: ${x.n.url || issue.html_url}`, { retry: false });
        x.n.state = "delivered";
      } catch (e) {
        console.log(`送り直しに失敗: ${e.message}`);
        x.n.state = e.unknown ? "unknown" : before;
      }
      await save(x);
    }
    const left = async () => (await entries({ github, repo }, issue.number)).some((x) => waiting(x.n));
    const all = await entries({ github, repo }, issue.number);
    if (!all.length || all.some((x) => waiting(x.n))) continue;
    await github.rest.issues.update({ ...repo, issue_number: issue.number, state: "closed", state_reason: "completed" });
    // 閉じる間に新しい記録が足されていたら、開き直す
    if (await left()) await github.rest.issues.update({ ...repo, issue_number: issue.number, state: "open" });
  }
}

module.exports = { TITLE, RESENDS, send, render, parse, openNotices, entries, post, resend };
