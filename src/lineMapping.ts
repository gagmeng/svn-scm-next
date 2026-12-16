/**
 * Line mapping for inline blame: map current editor lines back to the line
 * numbers of the last saved file (which is what cached blame describes).
 *
 * Every tracked document has `map[currentLine] = savedLine`, with `-1` for a
 * line whose content was created by the unsaved edits themselves — such a
 * line has no saved counterpart and must not borrow a neighboring line's
 * author. The map starts as the identity over the pre-edit line count and is
 * transformed on each `onDidChangeTextDocument` event. `contentChanges`
 * ranges are relative to the document *before* the event, so changes of one
 * event are applied from the bottom up to keep the earlier coordinates valid.
 */
export interface LineChangeRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface LineChange {
  range: LineChangeRange;
  text: string;
}

/** Identity map for a document with `lineCount` lines. */
export function newLineMap(lineCount: number): number[] {
  const count = Math.max(1, lineCount);
  const map = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    map[i] = i;
  }
  return map;
}

/** Net line-count change caused by one edit (inserted newlines minus removed). */
export function lineDelta(change: LineChange): number {
  const insertedNewlines = (change.text.match(/\n/g) ?? []).length;
  return insertedNewlines - (change.range.end.line - change.range.start.line);
}

function applySingle(map: number[], change: LineChange): number[] {
  const oldLineCount = map.length;
  const startLine = Math.max(
    0,
    Math.min(change.range.start.line, oldLineCount - 1)
  );
  // Allow endLine === oldLineCount: a range ending at (lineCount, 0) deletes
  // through the end of the document and leaves no trailing line.
  const endLine = Math.max(
    startLine,
    Math.min(change.range.end.line, oldLineCount)
  );
  const atDocumentEnd = endLine >= oldLineCount;
  const insertedNewlines = (change.text.match(/\n/g) ?? []).length;

  const before = map.slice(0, startLine);
  const after = atDocumentEnd ? [] : map.slice(endLine + 1);
  const first = map[startLine] ?? startLine;
  const last = atDocumentEnd ? first : (map[endLine] ?? endLine);

  let region: number[];
  if (startLine === endLine && !atDocumentEnd) {
    // Editing within one line keeps that line's blame. Lines the edit splits
    // off are new content (-1) — attributing them to the original line's
    // author showed uncommitted text as somebody else's commit.
    // An insertion at column 0 pushes the line's content down, so the new
    // lines come first and the old content lands on the last of them.
    region =
      change.range.start.character === 0 && insertedNewlines > 0
        ? [...new Array<number>(insertedNewlines).fill(-1), first]
        : [first, ...new Array<number>(insertedNewlines).fill(-1)];
  } else if (insertedNewlines === 0 && endLine > startLine) {
    // Removing newlines joins lines startLine..endLine into one line. If the
    // edit started mid-line, the original startLine's content leads the
    // result; otherwise whole lines were removed and endLine's content is
    // what remains at the joined position (unless the range ran past EOF).
    region =
      atDocumentEnd && change.range.start.character === 0
        ? []
        : [change.range.start.character > 0 ? first : last];
  } else {
    // Insertion (possibly at EOF) or multi-line replacement: lines born of
    // the inserted text are new content (-1); the final line still ends with
    // the suffix of old endLine (or of the line preceding an EOF insertion).
    region = new Array<number>(insertedNewlines).fill(-1);
    if (!atDocumentEnd || insertedNewlines === 0) {
      region.push(last);
    } else {
      region.push(first);
    }
  }

  return before.concat(region, after);
}

export function applyLineChanges(
  map: number[],
  changes: readonly LineChange[]
): number[] {
  const ordered = changes
    .slice()
    .sort(
      (a, b) =>
        b.range.start.line - a.range.start.line ||
        b.range.start.character - a.range.start.character
    );

  let result = map.slice();
  for (const change of ordered) {
    result = applySingle(result, change);
  }
  return result;
}
