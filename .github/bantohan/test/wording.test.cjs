"use strict";
// 通知・コメントに出る文では、本人を「有田さん」と書く
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("コードの中の文(コメント行を除く)に「Shin」が残っていない", () => {
  const dir = path.join(__dirname, "..");
  const left = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".cjs"))) {
    fs.readFileSync(path.join(dir, f), "utf8").split("\n").forEach((line, i) => {
      if (/Shin/.test(line.replace(/(^|\s)\/\/.*$/, ""))) left.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(left, []);
});
