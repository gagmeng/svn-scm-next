/**
 * Parse the stdout of `svn patch` (including `--dry-run` output).
 *
 * Status lines start with one or two action letters followed by the touched
 * path:
 *
 *   U         foo.txt      updated
 *    U        foo.txt      property updated
 *   UU        foo.txt      text and property updated
 *   G         foo.txt      merged with local modifications
 *   C         foo.txt      conflict
 *   A / D     foo.txt      added / deleted
 *
 * Everything else (`> ... already applied`, `Skipped missing target: ...`,
 * `Summary of conflicts:` and `Text conflicts: N`) is not a status line.
 */
export interface PatchStatus {
  status: string;
  path: string;
  conflict: boolean;
}

export interface ParsedPatchOutput {
  statuses: PatchStatus[];
  alreadyApplied: boolean;
  /** Number of `> hunk … already applied` lines reported by svn. */
  alreadyAppliedCount: number;
  skipped: string[];
}

const STATUS_LINE = /^([UADCGR]{1,2})\s+(\S.*)$/;
const SKIPPED_LINE = /^Skipped missing target:\s*(.+)$/i;

export function parsePatchOutput(output: string): ParsedPatchOutput {
  const statuses: PatchStatus[] = [];
  const skipped: string[] = [];
  let alreadyApplied = false;
  let alreadyAppliedCount = 0;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    if (line.startsWith(">")) {
      if (/already applied/i.test(line)) {
        alreadyApplied = true;
        alreadyAppliedCount++;
      }
      continue;
    }
    const statusMatch = STATUS_LINE.exec(line);
    if (statusMatch) {
      statuses.push({
        status: statusMatch[1],
        path: statusMatch[2].trim(),
        conflict: statusMatch[1].includes("C")
      });
      continue;
    }
    const skippedMatch = SKIPPED_LINE.exec(line);
    if (skippedMatch) {
      skipped.push(skippedMatch[1].trim().replace(/^['"]|['"]$/g, ""));
    }
  }

  return { statuses, alreadyApplied, alreadyAppliedCount, skipped };
}

/**
 * Count the text hunks in unified-diff patch content (`@@ … @@` headers).
 * Property-only changes use `## … ##` headers and are not counted here.
 */
export function countPatchHunks(patchText: string): number {
  let count = 0;
  for (const line of patchText.split(/\r?\n/)) {
    if (line.startsWith("@@ ")) {
      count++;
    }
  }
  return count;
}

/**
 * True when svn reported the patch as fully applied already.
 *
 * Re-applying a patch does not yield an empty output: svn prints one `G`
 * status line per file followed by a `> hunk … already applied` line for
 * every hunk. A partial application uses the same `G` status but only lists
 * the hunks that were already present, so the number of those lines is
 * compared with the patch's own hunk count — all hunks accounted for and
 * every status `G` means nothing was (or will be) changed.
 */
export function isPatchFullyApplied(
  parsed: ParsedPatchOutput,
  hunkCount: number
): boolean {
  return (
    hunkCount > 0 &&
    parsed.skipped.length === 0 &&
    parsed.alreadyAppliedCount >= hunkCount &&
    parsed.statuses.length > 0 &&
    parsed.statuses.every(status => /^G+$/.test(status.status))
  );
}
