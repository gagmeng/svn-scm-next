import * as assert from "assert";
import { applyLineChanges, lineDelta, newLineMap } from "../lineMapping";

function change(
  startLine: number,
  startChar: number,
  endLine: number,
  endChar: number,
  text: string
) {
  return {
    range: {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar }
    },
    text
  };
}

suite("Inline blame line mapping", () => {
  test("new map is the identity", () => {
    assert.deepStrictEqual(newLineMap(4), [0, 1, 2, 3]);
    assert.deepStrictEqual(newLineMap(0), [0]);
  });

  test("lineDelta counts inserted newlines minus replaced newlines", () => {
    assert.strictEqual(lineDelta(change(1, 0, 1, 0, "a\nb\n")), 2);
    assert.strictEqual(lineDelta(change(1, 0, 3, 0, "")), -2);
    assert.strictEqual(lineDelta(change(1, 0, 2, 0, "a\n")), 0);
  });

  test("inserting a line at column 0 marks it uncommitted and shifts later lines", () => {
    const map = applyLineChanges(newLineMap(5), [change(1, 0, 1, 0, "\n")]);
    // Current: 0, inserted (new content), 1, 2, 3, 4 — the inserted line has
    // no committed author (-1); the old content moved down one row.
    assert.deepStrictEqual(map, [0, -1, 1, 2, 3, 4]);
  });

  test("deleting a single line maps the next line to saved line 3", () => {
    // Saved lines 0..4; delete saved line 2 (0-based line 1).
    const map = applyLineChanges(newLineMap(5), [change(1, 0, 2, 0, "")]);
    // Current lines are saved 0, 2, 3, 4.
    assert.deepStrictEqual(map, [0, 2, 3, 4]);
  });

  test("deleting multiple lines maps the following line to the saved line after them", () => {
    // Saved lines 1..5 (0-based 0..4); delete old lines 2 and 3 (0-based 1..3).
    const map = applyLineChanges(newLineMap(5), [change(1, 0, 3, 0, "")]);
    // Current: old line 1 (index 0), old line 4 (index 3), old line 5 (index 4).
    assert.deepStrictEqual(map, [0, 3, 4]);
  });

  test("sequential edits are rebased correctly", () => {
    let map = newLineMap(4);
    map = applyLineChanges(map, [change(0, 0, 1, 0, "")]); // delete line 1
    assert.deepStrictEqual(map, [1, 2, 3]);
    map = applyLineChanges(map, [change(0, 0, 0, 0, "new\n")]); // insert at top
    assert.deepStrictEqual(map, [-1, 1, 2, 3]);
    map = applyLineChanges(map, [change(2, 0, 3, 0, "")]); // delete old line 2
    assert.deepStrictEqual(map, [-1, 1, 3]);
  });

  test("multiple changes in one event are applied bottom-up", () => {
    // Insert at top and delete line at bottom, both relative to pre-event doc.
    const map = applyLineChanges(newLineMap(5), [
      change(0, 0, 0, 0, "x\n"),
      change(3, 0, 5, 0, "")
    ]);
    // After bottom delete: [0,1,2] then top insert: [-1,0,1,2]
    assert.deepStrictEqual(map, [-1, 0, 1, 2]);
  });

  test("editing within a line keeps the blame of that line", () => {
    const map = applyLineChanges(newLineMap(3), [change(1, 2, 1, 4, "zz")]);
    assert.deepStrictEqual(map, [0, 1, 2]);
  });

  test("splitting a line keeps the first half and marks the split-off part new", () => {
    const map = applyLineChanges(newLineMap(3), [
      change(1, 2, 1, 2, "\nsplit")
    ]);
    assert.deepStrictEqual(map, [0, 1, -1, 2]);
  });

  test("a whole-block replacement marks the replacement lines new", () => {
    // Replace line 1 (the range ends at line 2 col 0, so line 2 survives)
    // with two fresh lines: 0, alpha, beta, old-2, old-3.
    const map = applyLineChanges(newLineMap(4), [
      change(1, 0, 2, 0, "alpha\nbeta\n")
    ]);
    assert.deepStrictEqual(map, [0, -1, -1, 2, 3]);
  });

  test("undoing an insertion restores the original attribution", () => {
    let map = newLineMap(3);
    map = applyLineChanges(map, [change(0, 0, 0, 0, "new\n")]);
    assert.deepStrictEqual(map, [-1, 0, 1, 2]);
    // Undo removes the inserted text: range covers the newline just written.
    map = applyLineChanges(map, [change(0, 0, 1, 0, "")]);
    assert.deepStrictEqual(map, [0, 1, 2]);
  });

  test("joining two lines keeps the leading line's attribution", () => {
    const map = applyLineChanges(newLineMap(4), [change(1, 2, 2, 0, "")]);
    // The edit starts mid-line, so old line 1's content leads the joined line.
    assert.deepStrictEqual(map, [0, 1, 3]);
  });

  test("deleting through the end of the document leaves no trailing line", () => {
    const map = applyLineChanges(newLineMap(5), [change(3, 0, 5, 0, "")]);
    assert.deepStrictEqual(map, [0, 1, 2]);
  });
});
