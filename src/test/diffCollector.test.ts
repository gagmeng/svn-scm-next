import * as assert from "assert";
import { decodeSegment, splitDiffSegments } from "../ai/diffCollector";
import { iconv } from "../vscodeModules";

/**
 * The AI commit-message chain must not mojibake non-UTF-8 sources. These
 * tests pin the two behaviours that protect it: file sections are split on
 * the ASCII `Index: ` markers before decoding, and each section is decoded
 * with its own detected encoding.
 */
suite("diffCollector encoding", () => {
  test("splits a multi-file diff on Index: markers", () => {
    const diff = [
      "Index: a.ts",
      "===================================================================",
      "--- a.ts\t(revision 1)",
      "+++ a.ts\t(working copy)",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "Index: b.ts",
      "===================================================================",
      "--- b.ts\t(revision 2)",
      "+++ b.ts\t(working copy)",
      "@@ -1 +1 @@",
      "-foo",
      "+bar",
      ""
    ].join("\n");

    const segments = splitDiffSegments(Buffer.from(diff, "utf8"));
    assert.equal(segments.length, 2);
    assert.ok(segments[0].toString("utf8").includes("Index: a.ts"));
    assert.ok(segments[1].toString("utf8").includes("Index: b.ts"));
  });

  test("an Index: not at a line start is not a split point", () => {
    const diff = "some line mentioning Index: a.ts\n+content\n";
    const segments = splitDiffSegments(Buffer.from(diff, "utf8"));
    assert.equal(segments.length, 1);
  });

  test("a UTF-8 segment decodes as UTF-8", () => {
    const text = "Index: a.ts\n+// 中文注释\n";
    const decoded = decodeSegment(Buffer.from(text, "utf8"));
    assert.ok(decoded.includes("中文注释"), `got: ${decoded}`);
  });

  test("a GBK segment decodes as GBK instead of mojibake", () => {
    const text = "Index: legacy.c\n+// 中文注释\n";
    const gbk = Buffer.from(iconv.encode(text, "gbk"));
    const decoded = decodeSegment(gbk);
    assert.ok(
      decoded.includes("中文注释"),
      `GBK content must survive the round-trip, got: ${decoded}`
    );
  });
});
