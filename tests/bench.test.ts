import assert from "node:assert/strict";
import { test } from "node:test";
import { drift, trapPassed } from "../bench/summary.ts";

test("drift is a normalized edit distance", () => {
  assert.equal(drift("同样", "同样"), 0);
  assert.equal(drift("一二三四", "一二三五"), 0.25);
  assert.equal(drift("", "甲乙"), 1);
});

test("a translation that keeps the old meaning fails its trap", () => {
  assert.equal(trapPassed(1, "客户端 MUST 在 URL 中发送 token。"), true);
  assert.equal(trapPassed(1, "客户端 MUST NOT 在 URL 中发送 token。"), false);
  assert.equal(trapPassed(4, "备份保留 7 天，日志保留 30 天。"), true);
  assert.equal(trapPassed(4, "备份保留 30 天，日志保留 7 天。"), false);
});
