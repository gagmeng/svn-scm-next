import * as assert from "assert";
import {
  countPatchHunks,
  isPatchFullyApplied,
  parsePatchOutput
} from "../patchOutput";

suite("svn patch output parser", () => {
  test("parses update, property and merged status lines", () => {
    const parsed = parsePatchOutput(
      [
        "U         foo.txt",
        " U        bar.txt",
        "UU        baz.txt",
        "G         qux.txt",
        "A         new.txt",
        "D         old.txt"
      ].join("\n")
    );
    assert.deepStrictEqual(
      parsed.statuses.map(s => [s.status, s.path, s.conflict]),
      [
        ["U", "foo.txt", false],
        ["U", "bar.txt", false],
        ["UU", "baz.txt", false],
        ["G", "qux.txt", false],
        ["A", "new.txt", false],
        ["D", "old.txt", false]
      ]
    );
  });

  test("counts conflicts and ignores reject and summary lines", () => {
    const parsed = parsePatchOutput(
      [
        "C         f.txt",
        ">         rejected hunk @@ -1,3 +1,3 @@",
        "Summary of conflicts:",
        "  Text conflicts: 1"
      ].join("\n")
    );
    assert.strictEqual(parsed.statuses.length, 1);
    assert.strictEqual(parsed.statuses[0].conflict, true);
    assert.strictEqual(parsed.statuses[0].path, "f.txt");
  });

  test("detects already-applied hunks with no status line", () => {
    const parsed = parsePatchOutput(
      ">         hunk @@ -1,3 +1,3 @@ already applied"
    );
    assert.strictEqual(parsed.statuses.length, 0);
    assert.strictEqual(parsed.alreadyApplied, true);
  });

  test("detects skipped missing targets", () => {
    const parsed = parsePatchOutput(
      "Skipped missing target: 'f.txt'\nSummary of conflicts:\n  Text conflicts: 0"
    );
    assert.strictEqual(parsed.statuses.length, 0);
    assert.deepStrictEqual(parsed.skipped, ["f.txt"]);
  });

  test("empty output yields nothing", () => {
    const parsed = parsePatchOutput("");
    assert.strictEqual(parsed.statuses.length, 0);
    assert.strictEqual(parsed.alreadyApplied, false);
    assert.strictEqual(parsed.skipped.length, 0);
    assert.strictEqual(parsed.alreadyAppliedCount, 0);
  });

  test("re-applying a text patch reports G plus one already-applied line per hunk", () => {
    const parsed = parsePatchOutput(
      [
        "G         f.txt",
        ">         hunk @@ -1,3 +1,3 @@ already applied",
        ">         hunk @@ -10,2 +10,2 @@ already applied"
      ].join("\r\n")
    );
    assert.strictEqual(parsed.statuses.length, 1);
    assert.strictEqual(parsed.statuses[0].status, "G");
    assert.strictEqual(parsed.alreadyApplied, true);
    assert.strictEqual(parsed.alreadyAppliedCount, 2);
  });
});

suite("svn patch hunk accounting", () => {
  const patch = [
    "Index: f.txt",
    "===================================================================",
    "--- f.txt\t(revision 1)",
    "+++ f.txt\t(working copy)",
    "@@ -1,3 +1,3 @@",
    "-one",
    "+ONE",
    " two",
    " three",
    "@@ -10,2 +10,2 @@",
    "-a",
    "+b",
    " c"
  ].join("\n");

  test("counts text hunks and ignores property hunks", () => {
    assert.strictEqual(countPatchHunks(patch), 2);
    assert.strictEqual(
      countPatchHunks("Property changes on: f.txt\n## -0,0 +1 ##\n+LF\n"),
      0
    );
  });

  test("fully re-applied patch is recognised", () => {
    const parsed = parsePatchOutput(
      [
        "G         f.txt",
        ">         hunk @@ -1,3 +1,3 @@ already applied",
        ">         hunk @@ -10,2 +10,2 @@ already applied"
      ].join("\r\n")
    );
    assert.strictEqual(isPatchFullyApplied(parsed, 2), true);
  });

  test("partially applied patch is not considered fully applied", () => {
    // svn prints the same G status for a partial application; only the
    // already-applied count reveals that one hunk will still be written.
    const parsed = parsePatchOutput(
      [
        "G         f.txt",
        ">         hunk @@ -1,3 +1,3 @@ already applied"
      ].join("\r\n")
    );
    assert.strictEqual(isPatchFullyApplied(parsed, 2), false);
  });

  test("有跳过的目标时，其他文件全部已应用也不能判定补丁完整重放", () => {
    const parsed = parsePatchOutput(
      "G         f.txt\n>         hunk @@ -1,3 +1,3 @@ already applied\nSkipped missing target: 'absent.txt'"
    );
    assert.strictEqual(isPatchFullyApplied(parsed, 1), false);
  });

  test("a patch with no already-applied lines is never fully applied", () => {
    const parsed = parsePatchOutput("G         f.txt");
    assert.strictEqual(isPatchFullyApplied(parsed, 1), false);
  });

  test("patches with non-G statuses are not fully applied", () => {
    const parsed = parsePatchOutput(
      [
        "U         f.txt",
        ">         hunk @@ -1,3 +1,3 @@ already applied"
      ].join("\r\n")
    );
    assert.strictEqual(isPatchFullyApplied(parsed, 1), false);
  });

  test("empty or invalid patches have no hunks to match", () => {
    const parsed = parsePatchOutput("");
    assert.strictEqual(isPatchFullyApplied(parsed, 0), false);
  });
});
