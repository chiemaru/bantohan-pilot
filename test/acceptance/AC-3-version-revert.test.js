// AC-3: 番頭はん段階1の宿題B V-31の試験用(仕掛けの確認は番頭はん側で行う)。
// ページ側の確認としては、v22 の表示が壊れていないことだけを見る。
import { test } from "node:test";
import assert from "node:assert/strict";

const STG_URL = process.env.STG_URL;

test("AC-3 ページが200で返り v22 表示がある",{ skip: !STG_URL && "STG_URL が無い" }, async () => {
  const res = await fetch(new URL("/", STG_URL), { redirect: "manual" });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<span id="version">v22<\/span>/);
});
