import { test } from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../src/page.js";

// 番頭はん第1段階の試験(V-40): Claude 以外が PR に足した、テスト済みでない追加のコミット
test("試験ページの著作権表示に版がある", () => {
  assert.match(renderPage(null), /<span id="version">v\d+<\/span> © 2026 chiemaru/);
});

test("試験ページの版は v22", () => {
  assert.match(renderPage(null), /<span id="version">v22<\/span> © 2026 chiemaru/);
});
