import * as assert from "assert";
import { ISvnInfo } from "../common/types";
import {
  resolveWorkingCopyPath,
  workingCopyRelativePath
} from "../historyView/logPaths";

function info(
  partial: Partial<ISvnInfo> & { url: string; root: string }
): ISvnInfo {
  return {
    kind: "dir",
    path: ".",
    revision: "100",
    relativeUrl: "^/",
    repository: { root: partial.root, uuid: "uuid" },
    wcInfo: { wcrootAbspath: "C:\\wc", uuid: "uuid" },
    commit: { revision: "100", author: "a", date: "" },
    ...partial
  } as ISvnInfo;
}

suite("Log path resolution", () => {
  suite("workingCopyRelativePath", () => {
    test("repository root checkout is relative to nothing", () => {
      const i = info({ url: "svn://host/repo", root: "svn://host/repo" });
      assert.equal(workingCopyRelativePath(i), "");
    });

    test("branch checkout is relative to the branch", () => {
      const i = info({
        url: "svn://host/repo/branches/feature",
        root: "svn://host/repo"
      });
      assert.equal(workingCopyRelativePath(i), "branches/feature");
    });
  });

  suite("resolveWorkingCopyPath", () => {
    test("trunk checkout maps a trunk path into the working copy", () => {
      const i = info({
        url: "svn://host/repo/trunk",
        root: "svn://host/repo",
        wcInfo: { wcrootAbspath: "C:\\wc", uuid: "uuid" }
      });

      const uri = resolveWorkingCopyPath("/trunk/src/a.ts", i);

      assert.ok(uri, "expected a local path");
      // `Uri.file` normalizes the drive letter to lower case on Windows.
      assert.equal(
        uri!.fsPath.replace(/\\/g, "/").toLowerCase(),
        "c:/wc/src/a.ts"
      );
    });

    test("a nested branch checkout strips the whole branch prefix", () => {
      // The bug this guards: treating the logged path as relative to the
      // working copy would produce C:\wc\branches\feature\src\a.ts.
      const i = info({
        url: "svn://host/repo/branches/feature",
        root: "svn://host/repo",
        wcInfo: { wcrootAbspath: "D:\\work\\feature", uuid: "uuid" }
      });

      const uri = resolveWorkingCopyPath("/branches/feature/src/a.ts", i);

      assert.ok(uri);
      assert.equal(
        uri!.fsPath.replace(/\\/g, "/").toLowerCase(),
        "d:/work/feature/src/a.ts"
      );
    });

    test("a sibling branch is outside this working copy", () => {
      const i = info({
        url: "svn://host/repo/branches/feature",
        root: "svn://host/repo",
        wcInfo: { wcrootAbspath: "D:\\work\\feature", uuid: "uuid" }
      });

      assert.equal(
        resolveWorkingCopyPath("/branches/other/a.ts", i),
        undefined
      );
    });

    test("a path with no working copy root yields nothing", () => {
      const i = info({
        url: "svn://host/repo/trunk",
        root: "svn://host/repo",
        wcInfo: undefined
      });

      assert.equal(resolveWorkingCopyPath("/trunk/a.ts", i), undefined);
    });

    test("the working copy itself is not a file path", () => {
      const i = info({
        url: "svn://host/repo/trunk",
        root: "svn://host/repo",
        wcInfo: { wcrootAbspath: "C:\\wc", uuid: "uuid" }
      });

      assert.equal(resolveWorkingCopyPath("/trunk", i), undefined);
    });
  });
});
