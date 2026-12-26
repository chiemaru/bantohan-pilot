// 試験用の1ページ。チケットの実装はここ(と src/ の下)を変える。
export const TITLE = "番頭はん 試験ページ";

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// 日本時間(UTC+9)の「年-月-日 時:分」。月・日・時・分は2桁。
export function formatJst(date) {
  const d = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// 全体をエスケープしたあと、属性なしの装飾タグだけ元に戻す(許可リスト方式)。
const ALLOWED_TAGS = "b|i|u|s|em|strong|small|br|p|ul|ol|li";
export function sanitizeMsg(s) {
  return escapeHtml(s).replace(
    new RegExp(`&lt;(\\/?)(${ALLOWED_TAGS})&gt;`, "gi"),
    (_, slash, tag) => `<${slash}${tag.toLowerCase()}>`,
  );
}

export function renderPage(name, now = new Date(), msg = null) {
  const greeting = name
    ? `\n<p id="greeting">こんにちは、${escapeHtml(name)}さん</p>`
    : "";
  // msg は装飾タグだけ許可して出す(スクリプトや属性は無効化)。
  const announcement = msg ? `\n<div id="announcement">${sanitizeMsg(msg)}</div>` : "";
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${TITLE}</title>
</head>
<body>
<main>
<h1>${TITLE}</h1>
<p id="trial-status">試験運用中</p>${announcement}${greeting}
<p id="notice">番頭はんの試験チケットで追加した案内です。</p>
<p id="message">このページは番頭はんの動作確認用です。</p>
</main>
<p id="rendered-at">表示日時: ${formatJst(now)}</p>
<footer id="copyright"><span id="version">v20</span> © 2026 chiemaru</footer>
</body>
</html>`;
}
