import * as assert from "assert";
import { Uri } from "vscode";
import { IRemoteRepository } from "../remoteRepository";
import {
  findPreviousRevision,
  resolveEntryDiffSides
} from "../historyView/common";

/**
 * `findPreviousRevision` decides which two revisions a log-entry diff compares.
 * The old implementation took "the second entry of the full log with limit 2",
 * which returns an unrelated commit whenever the file was not touched in the
 * revision immediately before. These tests pin the corrected behaviour without
 * shelling out to `svn`.
 */
function fakeRepo(
  lastChanged: (target: string, revision: string) => string | undefined,
  /**
   * The repository root, or `null` for a repository that reports none. A
   * separate value from `undefined` because `undefined` means "not given,
   * use the default" for an optional parameter.
   */
  repositoryRoot: string | undefined | null = "svn://host/repo"
): IRemoteRepository {
  return {
    lastChangedRevision: async (target: string | Uri, revision: string) =>
      lastChanged(String(target), revision),
    log: async () => [],
    show: async () => "",
    getRepositoryRoot: () => repositoryRoot ?? undefined,
    getPathNormalizer: () =>
      ({
        parse: (p: string) => ({ remoteFullPath: Uri.parse(p) })
      }) as any,
    branchRoot: Uri.parse("svn://host/repo")
  } as unknown as IRemoteRepository;
}

suite("findPreviousRevision", () => {
  test("uses the path's own last change, not revision-1", async () => {
    // The file was last changed in r10 and the commit under inspection is
    // r50: the previous *content* is r10, not r49.
    const repo = fakeRepo(() => "10");
    assert.equal(await findPreviousRevision(repo, "/trunk/a.ts", "50"), "10");
  });

  test("a change in the inspected revision steps back one", async () => {
    const repo = fakeRepo(() => "50");
    assert.equal(await findPreviousRevision(repo, "/trunk/a.ts", "50"), "49");
  });

  test("revision 1 changed in revision 1 has no predecessor", async () => {
    const repo = fakeRepo(() => "1");
    assert.equal(await findPreviousRevision(repo, "/a.ts", "1"), undefined);
  });

  test("a path with no history yields undefined", async () => {
    const repo = fakeRepo(() => undefined);
    assert.equal(
      await findPreviousRevision(repo, "/trunk/new.ts", "50"),
      undefined
    );
  });

  test("a non-numeric revision is rejected without a svn call", async () => {
    let called = false;
    const repo = fakeRepo(() => {
      called = true;
      return "1";
    });

    assert.equal(await findPreviousRevision(repo, "/a.ts", "HEAD"), undefined);
    assert.equal(called, false);
  });

  test("a path added later has no previous content", async () => {
    // `svn log` reports "path not found" for r6 when the file was added in
    // r7; `lastChangedRevision` turns that into undefined.
    const repo = fakeRepo(() => undefined);
    assert.equal(
      await findPreviousRevision(repo, "/trunk/late.ts", "7"),
      undefined
    );
  });

  test("anchors a repository-relative log path to the repository root", async () => {
    // The regression this guards: `svn log -v` reports `/trunk/a.ts`, and
    // passing that to `svn` on Windows resolves it to `C:\trunk\a.ts`, which
    // is not a working copy. The query failed, the failure read as "no
    // history", and every diff showed an empty left side.
    const seen: string[] = [];
    const repo = fakeRepo(target => {
      seen.push(target);
      return "10";
    });

    await findPreviousRevision(repo, "/trunk/a.ts", "50");

    assert.deepStrictEqual(seen, ["svn://host/repo/trunk/a.ts"]);
  });

  test("leaves an already absolute URL alone", async () => {
    const seen: string[] = [];
    const repo = fakeRepo(target => {
      seen.push(target);
      return "10";
    });

    await findPreviousRevision(repo, "svn://host/repo/trunk/a.ts", "50");

    assert.deepStrictEqual(seen, ["svn://host/repo/trunk/a.ts"]);
  });

  test("does not guess a root when the repository has none", async () => {
    // A local `file://` repository reports no root in some layouts; leaving
    // the path as it came is better than inventing a URL for it.
    const seen: string[] = [];
    const repo = fakeRepo(target => {
      seen.push(target);
      return "10";
    }, null);

    await findPreviousRevision(repo, "/trunk/a.ts", "50");

    assert.deepStrictEqual(seen, ["/trunk/a.ts"]);
  });
});

suite("resolveEntryDiffSides", () => {
  test("A compares an empty side against the revision", async () => {
    // An addition must not look for a previous revision at all: for a copied
    // file that would show the copy source under a different path.
    let called = false;
    const repo = fakeRepo(() => {
      called = true;
      return "3";
    });

    const sides = await resolveEntryDiffSides(repo, "/trunk/new.ts", "8", "A");

    assert.deepEqual(sides, {
      leftRevision: undefined,
      leftIsEmpty: true,
      rightRevision: "8",
      rightIsEmpty: false
    });
    assert.equal(called, false);
  });

  test("D queries one revision earlier and leaves the right side empty", async () => {
    // r8 deleted the file, so the path does not exist *at* r8; the history
    // query has to start at r7 or `svn log` answers "path not found".
    const seen: Array<[string, string]> = [];
    const repo = fakeRepo((target, revision) => {
      seen.push([target, revision]);
      return "4";
    });

    const sides = await resolveEntryDiffSides(repo, "/trunk/b4.ts", "8", "D");

    // The logged path is anchored to the repository URL before it reaches
    // `svn`, so it is not passed on as a bare `/trunk/...` that Windows would
    // resolve against the current drive.
    assert.deepEqual(seen, [["svn://host/repo/trunk/b4.ts", "7"]]);
    assert.deepEqual(sides, {
      leftRevision: "4",
      leftIsEmpty: false,
      rightRevision: "8",
      rightIsEmpty: true
    });
  });

  test("a deletion in revision 1 has no left side", async () => {
    const repo = fakeRepo(() => {
      throw new Error("must not query revision 0");
    });

    const sides = await resolveEntryDiffSides(repo, "/a.ts", "1", "D");

    assert.equal(sides.leftRevision, undefined);
    assert.equal(sides.leftIsEmpty, true);
    assert.equal(sides.rightIsEmpty, true);
  });

  test("M compares against the path's own previous change", async () => {
    const repo = fakeRepo(() => "10");

    const sides = await resolveEntryDiffSides(repo, "/trunk/a.ts", "50", "M");

    assert.deepEqual(sides, {
      leftRevision: "10",
      leftIsEmpty: false,
      rightRevision: "50",
      rightIsEmpty: false
    });
  });

  test("R behaves like M", async () => {
    const repo = fakeRepo(() => "10");

    const sides = await resolveEntryDiffSides(repo, "/trunk/a.ts", "50", "R");

    assert.equal(sides.leftRevision, "10");
    assert.equal(sides.rightIsEmpty, false);
  });
});
