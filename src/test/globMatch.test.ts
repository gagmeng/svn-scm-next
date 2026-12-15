import * as assert from "assert";
import { matchAll, match } from "../util/globMatch";

suite("Glob match testing", () => {
  test("Test single match", () => {
    const matcher = match("**/*.js");

    assert.ok(matcher.match("test/tester.js"));
    assert.ok(matcher.match("tester/testing/test/tester.js"));
  });

  test("Test Multiple Matches", () => {
    const patterns = ["**/.git", "**/.hg", "**/vendor", "**/node_modules"];

    assert.strictEqual(matchAll(".git/test", patterns), false);
    assert.strictEqual(matchAll(".hg/test", patterns), false);
    assert.strictEqual(matchAll("vendor/test", patterns), false);
    assert.strictEqual(
      matchAll("project/test/node_modules/test/index.js", patterns),
      false
    );
  });

  test("The same globs answer the same with different options", () => {
    // 编译缓存按「模式 + 选项」为键：同一组模式在 `dot` 与 `matchBase`
    // 不同时不能复用同一个匹配器。
    const patterns = ["**/*"];

    assert.strictEqual(
      matchAll(".cache/file", patterns, { dot: true }),
      true,
      "dot: true lets the wildcard cover a dot-directory"
    );
    assert.strictEqual(
      matchAll(".cache/file", patterns),
      false,
      "without dot, a leading-dot directory is not matched"
    );

    const basePatterns = ["*.tmp"];
    assert.strictEqual(
      matchAll("a/b/file.tmp", basePatterns, { matchBase: true }),
      true
    );
    assert.strictEqual(
      matchAll("a/b/file.tmp", basePatterns),
      false,
      "matchBase must not leak from the earlier call"
    );
  });

  test("Exclusions still apply after inclusions", () => {
    const patterns = ["**/build/**", "!**/build/keep/**"];
    assert.strictEqual(matchAll("build/out.js", patterns), true);
    assert.strictEqual(matchAll("build/keep/out.js", patterns), false);
  });
});
