import * as assert from "assert";
import { parseDiffStats, statPathKey, totalLineStats } from "../diffStats";

suite("diff line statistics", () => {
  test("counts a pure insertion as added", () => {
    const stats = parseDiffStats(
      [
        "Index: trunk/a.txt",
        "===================================================================",
        "--- trunk/a.txt\t(revision 1)",
        "+++ trunk/a.txt\t(revision 2)",
        "@@ -1,0 +2,3 @@",
        "+one",
        "+two",
        "+three"
      ].join("\n")
    );
    assert.deepStrictEqual(stats, {
      "trunk/a.txt": { added: 3, deleted: 0, modified: 0 }
    });
  });

  test("counts a pure deletion as deleted", () => {
    const stats = parseDiffStats(
      ["Index: trunk/a.txt", "@@ -2,2 +1,0 @@", "-old one", "-old two"].join(
        "\n"
      )
    );
    assert.deepStrictEqual(stats, {
      "trunk/a.txt": { added: 0, deleted: 2, modified: 0 }
    });
  });

  test("pairs a replacement as modified, not one of each", () => {
    const stats = parseDiffStats(
      [
        "Index: trunk/a.txt",
        "@@ -2 +2 @@",
        "-b",
        "+B",
        "@@ -3,0 +4 @@",
        "+d"
      ].join("\n")
    );
    assert.deepStrictEqual(stats, {
      "trunk/a.txt": { added: 1, deleted: 0, modified: 1 }
    });
  });

  test("pairs only the common part of a mixed hunk", () => {
    const stats = parseDiffStats(
      [
        "Index: trunk/a.txt",
        "@@ -1,2 +1,4 @@",
        "-a",
        "-b",
        "+A",
        "+B",
        "+C",
        "+D"
      ].join("\n")
    );
    assert.deepStrictEqual(stats, {
      "trunk/a.txt": { added: 2, deleted: 0, modified: 2 }
    });
  });

  test("ignores property-only sections and binary markers", () => {
    const stats = parseDiffStats(
      [
        "Index: trunk/b.bin",
        "===================================================================",
        "Cannot display: file marked as a binary type.",
        "svn:mime-type = application/octet-stream",
        "Index: trunk/b.bin",
        "===================================================================",
        "Property changes on: trunk/b.bin",
        "___________________________________________________________________",
        "Added: svn:mime-type",
        "## -0,0 +1 ##",
        "+application/octet-stream",
        "\\ No newline at end of property"
      ].join("\n")
    );
    assert.deepStrictEqual(stats, {});
  });

  test("a hunk whose last line starts with a plus is not confused by property text", () => {
    const stats = parseDiffStats(
      [
        "Index: trunk/a.txt",
        "@@ -1 +1,2 @@",
        "-a",
        "+a",
        "+b",
        "Index: trunk/c.txt",
        "@@ -1 +1 @@",
        "-x",
        "+y"
      ].join("\n")
    );
    assert.deepStrictEqual(stats, {
      "trunk/a.txt": { added: 1, deleted: 0, modified: 1 },
      "trunk/c.txt": { added: 0, deleted: 0, modified: 1 }
    });
  });

  test("handles CRLF diffs and paths with spaces", () => {
    const stats = parseDiffStats(
      [
        "Index: trunk/sub dir/file name.txt",
        "===================================================================",
        "@@ -1,0 +2 @@",
        "+line\r"
      ].join("\r\n")
    );
    assert.deepStrictEqual(stats, {
      "trunk/sub dir/file name.txt": { added: 1, deleted: 0, modified: 0 }
    });
  });

  test("normalizes repository paths for lookup and totals", () => {
    assert.strictEqual(statPathKey("/trunk/src/a.ts"), "trunk/src/a.ts");
    assert.strictEqual(statPathKey("trunk\\src\\a.ts"), "trunk/src/a.ts");

    const files = {
      "trunk/a.ts": { added: 2, deleted: 1, modified: 3 },
      "trunk/b.ts": { added: 1, deleted: 0, modified: 0 }
    };
    assert.deepStrictEqual(
      totalLineStats(files, ["/trunk/a.ts", "/trunk/b.ts", "/trunk/c.ts"]),
      { added: 3, deleted: 1, modified: 3 }
    );
    assert.strictEqual(
      totalLineStats(files, ["/trunk/c.ts"]),
      undefined,
      "no stats means no total rather than +0 -0 ~0"
    );
    assert.strictEqual(totalLineStats(undefined, ["/trunk/a.ts"]), undefined);
  });
});
