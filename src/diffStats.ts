/**
 * Line counts for one file in a commit, split into the three kinds a reader
 * cares about: added, deleted, and modified (a hunk line removed and replaced
 * by another line counts as one modification, not as one of each).
 */
export interface LineStats {
  added: number;
  deleted: number;
  modified: number;
}

/**
 * Normalize a repository path so the path in `svn log --xml` (`/trunk/a.ts`)
 * and the path in `svn diff` (`trunk/a.ts` relative to the repository root)
 * address the same map entry.
 */
export function statPathKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse the unified diff of a single revision (`svn diff -c REV`) into
 * per-file line statistics.
 *
 * Only text hunks (`@@ -a,b +c,d @@`) are counted; property changes
 * (`Property changes on:` / `## … ##` sections) and binary markers
 * (`Cannot display: file marked as a binary type.`) produce no hunks and are
 * omitted from the result — the caller renders those rows as "no stats"
 * rather than as zero additions.
 *
 * Inside each hunk the removed and added lines are paired up: the smaller of
 * the two counts is "modified", and only the surplus is "added" or "deleted".
 * A one-line replacement therefore reads `~1`, not `+1 −1`.
 */
export function parseDiffStats(patch: string): Record<string, LineStats> {
  const result: Record<string, LineStats> = {};
  const lines = patch.split(/\r?\n/);

  let path: string | undefined;
  let current: LineStats | undefined;

  const commit = () => {
    if (
      path !== undefined &&
      current !== undefined &&
      (current.added > 0 || current.deleted > 0 || current.modified > 0)
    ) {
      const existing = result[path];
      if (existing) {
        existing.added += current.added;
        existing.deleted += current.deleted;
        existing.modified += current.modified;
      } else {
        result[path] = current;
      }
    }
    path = undefined;
    current = undefined;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith("Index: ")) {
      commit();
      path = line.slice("Index: ".length).trim();
      current = { added: 0, deleted: 0, modified: 0 };
      i++;
      continue;
    }

    const header = HUNK_HEADER.exec(line);
    if (header && current) {
      let oldCount = header[2] === undefined ? 1 : Number(header[2]);
      let newCount = header[4] === undefined ? 1 : Number(header[4]);
      let plus = 0;
      let minus = 0;
      i++;

      // The hunk header gives exactly how many old and new lines follow, so
      // read those lines and stop: a following property section also has
      // lines starting with `+`/`-`, and counting those would inflate the
      // text statistics.
      while (i < lines.length && (oldCount > 0 || newCount > 0)) {
        const body = lines[i];
        if (body.startsWith("\\")) {
          i++;
          continue;
        }
        if (body.startsWith("+")) {
          plus++;
          newCount--;
          i++;
          continue;
        }
        if (body.startsWith("-")) {
          minus++;
          oldCount--;
          i++;
          continue;
        }
        if (body.startsWith(" ")) {
          oldCount--;
          newCount--;
          i++;
          continue;
        }
        break;
      }

      const modified = Math.min(plus, minus);
      current.modified += modified;
      current.added += plus - modified;
      current.deleted += minus - modified;
      continue;
    }

    i++;
  }

  commit();
  return result;
}

/**
 * Sum the statistics of every file that has them.
 *
 * Returns `undefined` when no file in the revision has a line count (binary
 * or property-only commits), so the header can omit the total rather than
 * claim `+0 −0 ~0`.
 */
export function totalLineStats(
  files: Record<string, LineStats> | undefined,
  paths: string[]
): LineStats | undefined {
  if (!files) {
    return undefined;
  }
  let found = false;
  const total: LineStats = { added: 0, deleted: 0, modified: 0 };
  for (const path of paths) {
    const stats = files[statPathKey(path)];
    if (!stats) {
      continue;
    }
    found = true;
    total.added += stats.added;
    total.deleted += stats.deleted;
    total.modified += stats.modified;
  }
  return found ? total : undefined;
}
