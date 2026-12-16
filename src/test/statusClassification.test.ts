import * as assert from "assert";
import * as path from "path";
import { IFileStatus, Status, PropStatus } from "../common/types";
import {
  classifyStatuses,
  withoutExternalChildren
} from "../statusClassification";

/**
 * The classification rules used to live inline in `Repository.updateModelState`
 * and could only be exercised through a real working copy. These tests pin the
 * decision table itself: each entry's fate is a two-line fixture.
 */

function entry(
  filePath: string,
  status: string,
  extra: Partial<IFileStatus> = {}
): IFileStatus {
  return {
    path: filePath,
    status,
    props: PropStatus.NONE,
    wcStatus: { locked: false, switched: false, treeConflicted: false },
    ...extra
  };
}

const workspaceRoot = process.platform === "win32" ? "C:\\wc" : "/wc";

function classify(
  statuses: IFileStatus[],
  overrides: Partial<{
    excludeList: string[];
    ignoreList: string[];
    hideUnversioned: boolean;
  }> = {}
) {
  return classifyStatuses(statuses, {
    workspaceRoot,
    excludeList: [],
    ignoreList: [],
    hideUnversioned: false,
    statusPaths: new Set(statuses.map(s => s.path)),
    ...overrides
  });
}

/** Basenames, which is what the SCM view shows for each resource. */
const basenames = (resources: { resourceUri: { fsPath: string } }[]) =>
  resources.map(r => path.basename(r.resourceUri.fsPath));

suite("Status classification", () => {
  test("a modified file becomes a change, a conflict a conflict", () => {
    const result = classify([
      entry("src/app.ts", Status.MODIFIED),
      entry("src/broken.ts", Status.CONFLICTED)
    ]);

    assert.deepStrictEqual(basenames(result.changes), ["app.ts"]);
    assert.deepStrictEqual(basenames(result.conflicts), ["broken.ts"]);
    assert.strictEqual(result.unversioned.length, 0);
  });

  test("an unchanged entry with no property change is dropped", () => {
    const result = classify([
      entry("src/same.ts", Status.NORMAL, { props: PropStatus.NONE })
    ]);

    assert.strictEqual(result.changes.length, 0);
  });

  test("a normalized entry with a changelist stays a changelist member", () => {
    // 属性没变、内容没变，但只要在 changelist 里就不能被当作「无变化」丢掉。
    const result = classify([
      entry("src/queued.ts", Status.NORMAL, {
        props: PropStatus.NONE,
        changelist: "release"
      })
    ]);

    assert.strictEqual(result.changes.length, 0, "not a plain change");
    assert.deepStrictEqual(basenames(result.changelists.get("release") ?? []), [
      "queued.ts"
    ]);
  });

  test("unversioned files honour the hide setting", () => {
    const visible = classify([entry("new.txt", Status.UNVERSIONED)]);
    assert.strictEqual(visible.unversioned.length, 1);

    const hidden = classify([entry("new.txt", Status.UNVERSIONED)], {
      hideUnversioned: true
    });
    assert.strictEqual(hidden.unversioned.length, 0);
  });

  test("a conflict leftover is hidden when the file itself is in the scan", () => {
    const result = classify([
      entry("src/app.ts", Status.CONFLICTED),
      entry("src/app.ts.mine", Status.UNVERSIONED),
      entry("src/app.ts.r123", Status.UNVERSIONED),
      // The real file is gone from the scan: its leftover stays visible, or a
      // deletion would leave nothing to remove.
      entry("src/other.ts.mine", Status.UNVERSIONED)
    ]);

    assert.deepStrictEqual(basenames(result.unversioned), ["other.ts.mine"]);
  });

  test("ignore patterns apply to unversioned files", () => {
    const result = classify(
      [
        entry("build/out.js", Status.UNVERSIONED),
        entry("src/keep.js", Status.UNVERSIONED)
      ],
      { ignoreList: ["**/build/**"] }
    );

    assert.deepStrictEqual(basenames(result.unversioned), ["keep.js"]);
  });

  test("exclude patterns drop entries before they are classified", () => {
    const result = classify(
      [
        entry("node_modules/x/index.js", Status.MODIFIED),
        entry("src/app.ts", Status.MODIFIED)
      ],
      { excludeList: ["**/node_modules/**"] }
    );

    assert.deepStrictEqual(basenames(result.changes), ["app.ts"]);
  });

  test("locked and switched entries are skipped but mark the working copy", () => {
    const locked = classify([
      entry("src/locked.ts", Status.NORMAL, {
        wcStatus: { locked: true, switched: false, treeConflicted: false }
      })
    ]);
    assert.strictEqual(locked.changes.length, 0);
    assert.strictEqual(locked.needCleanUp, false, "only '.' sets needCleanUp");

    const switched = classify([
      entry("src/switched.ts", Status.MODIFIED, {
        wcStatus: { locked: false, switched: true, treeConflicted: false }
      })
    ]);
    assert.strictEqual(switched.changes.length, 0);
    assert.strictEqual(switched.isIncomplete, true);
    assert.strictEqual(switched.hasSwitched, true);
  });

  test("the '.' entry carries the working copy's own state", () => {
    const result = classify([
      entry(".", Status.NORMAL, {
        wcStatus: { locked: true, switched: false, treeConflicted: false }
      })
    ]);

    assert.strictEqual(result.needCleanUp, true);
  });

  test("ignored entries are reported separately and count as no change", () => {
    const result = classify([entry("tmp/x", Status.IGNORED)]);

    assert.strictEqual(result.ignored.length, 1);
    assert.strictEqual(result.changes.length, 0);
  });

  test("entries with a server-side status are remote changes too", () => {
    const result = classify([
      entry("src/app.ts", Status.MODIFIED, {
        reposStatus: { props: PropStatus.NONE, item: Status.MODIFIED }
      })
    ]);

    assert.strictEqual(result.remoteChanges.length, 1);
    assert.strictEqual(result.changes.length, 1, "and still a local change");
  });

  test("a server-side file lock never hides a local modification", () => {
    // Regression: `repos-status.lock` used to be folded into the working-copy
    // lock flag, and locked entries were skipped wholesale — the file
    // vanished from SCM together with its staged state.
    const result = classify([
      entry("src/app.ts", Status.MODIFIED, {
        reposStatus: {
          props: PropStatus.NONE,
          item: Status.MODIFIED,
          lock: { token: "opaquelocktoken:x", owner: "someone-else" }
        }
      })
    ]);

    assert.strictEqual(result.changes.length, 1, "the change stays visible");
    assert.strictEqual(result.conflicts.length, 0);
    assert.strictEqual(result.remoteChanges.length, 1);
  });

  test("a tree conflict on a clean entry lands in the conflicts group", () => {
    // svn reports `item=normal, props=none, tree-conflicted=true`; treating
    // it as unchanged reported "no conflicts" while commits were blocked.
    const result = classify([
      entry("src/moved.ts", Status.NORMAL, {
        wcStatus: { locked: false, switched: false, treeConflicted: true }
      })
    ]);

    assert.strictEqual(result.changes.length, 0, "not a plain change");
    assert.strictEqual(result.conflicts.length, 1);
    assert.strictEqual(result.conflicts[0].conflictKind, "tree");
  });

  test("a property conflict lands in the conflicts group, not in changes", () => {
    const result = classify([
      entry("src/meta.ts", Status.NORMAL, { props: PropStatus.CONFLICTED })
    ]);

    assert.strictEqual(result.changes.length, 0);
    assert.strictEqual(result.conflicts.length, 1);
    assert.strictEqual(result.conflicts[0].conflictKind, "props");
  });

  test("a text conflict is classified as a text conflict", () => {
    const result = classify([entry("src/broken.ts", Status.CONFLICTED)]);

    assert.strictEqual(result.conflicts.length, 1);
    assert.strictEqual(result.conflicts[0].conflictKind, "text");
  });
});

suite("External copies", () => {
  test("children of an external are dropped, and so is the external root", () => {
    // The caller separates `statusExternal` first; `withoutExternalChildren`
    // drops the EXTERNAL markers themselves so the result is only the entries
    // the SCM view should list.
    const statuses = [
      entry("lib", Status.EXTERNAL),
      entry("lib/a.ts", Status.MODIFIED),
      entry("lib/deep/b.ts", Status.MODIFIED),
      // A sibling whose name merely shares the prefix is not inside it.
      entry("library/c.ts", Status.MODIFIED)
    ];

    const result = withoutExternalChildren(statuses, new Set(["lib"]));

    assert.deepStrictEqual(
      result.map(s => s.path),
      ["library/c.ts"]
    );
  });

  test("nested externals keep their own children filtered", () => {
    const statuses = [
      entry("a", Status.EXTERNAL),
      entry("a/b", Status.EXTERNAL),
      entry("a/b/file.ts", Status.MODIFIED),
      entry("a/other.ts", Status.MODIFIED)
    ];

    const result = withoutExternalChildren(statuses, new Set(["a", "a/b"]));

    assert.deepStrictEqual(
      result.map(s => s.path),
      []
    );
  });

  test("no externals leaves every entry untouched", () => {
    const statuses = [
      entry("src/a.ts", Status.MODIFIED),
      entry("src/b.ts", Status.ADDED)
    ];

    assert.deepStrictEqual(
      withoutExternalChildren(statuses, new Set()).map(s => s.path),
      ["src/a.ts", "src/b.ts"]
    );
  });
});
