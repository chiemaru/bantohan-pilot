// Slack への知らせと、Slack が使えないときの代わりの知らせ(GitHub の Issue)。守るファイル。
// 代わりの Issue は1つだけ開き、2件目からはコメントで足す。Slack に届いた文を Issue にも書くことはしない。
"use strict";

const TITLE = "Slack に届かなかった知らせ";

// Slack に送る。混雑(429)と相手側の一時的な失敗(5xx)だけ、1回送り直す。
// 応答が無いときは届いているかもしれないので、送り直さない
async function send(webhook, text, { wait = 3000 } = {}) {
  for (let i = 0; ; i++) {
    const res = await fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(15000) });
    if (res.ok) return;
    if (i > 0 || (res.status !== 429 && res.status < 500)) throw new Error(`Slack HTTP ${res.status}`);
    await new Promise((r) => setTimeout(r, wait));
  }
}

// 番頭はんが開いた知らせの Issue(古い順)。だれでも同じ題名の Issue を作れるので、bot が作ったものだけを見る
async function openNotices({ github, repo }) {
  const list = await github.paginate(github.rest.issues.listForRepo, { ...repo, state: "open", per_page: 100 });
  return list.filter((i) => !i.pull_request && i.title === TITLE && i.user?.type === "Bot").sort((a, b) => a.number - b.number);
}

const quote = (text) => `~~~text\n${String(text).replace(/~~~/g, "~ ~ ~").slice(0, 5000)}\n~~~`;

// 代わりの Issue に書く。有田さんへの呼びかけ(スマホの GitHub アプリに届く)は、開くときと急ぎのときだけ
async function post({ github, repo }, owner, text, { urgent = false } = {}) {
  const add = (n) => github.rest.issues.createComment({ ...repo, issue_number: n, body: `${urgent ? `@${owner} 急ぎです。\n\n` : ""}${quote(text)}` });
  const [open] = await openNotices({ github, repo });
  if (open) return add(open.number);
  const body = `@${owner} Slack に送れなかったので、ここで知らせます。Slack に送れるようになると、「息してまっか？」が自動で閉じます。\n\n${quote(text)}`;
  const mine = (await github.rest.issues.create({ ...repo, title: TITLE, body })).data.number;
  // 同時に2つの実行が開いたら、古いほうに寄せる
  const [first] = await openNotices({ github, repo });
  if (first && first.number < mine) {
    await add(first.number);
    await github.rest.issues.update({ ...repo, issue_number: mine, state: "closed", state_reason: "not_planned" });
  }
}

async function close({ github, repo }, notices) {
  for (const n of notices) await github.rest.issues.update({ ...repo, issue_number: n.number, state: "closed", state_reason: "completed" });
}

module.exports = { TITLE, send, openNotices, post, close };
