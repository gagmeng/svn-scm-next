import { posix as path } from "path";
import { Uri } from "vscode";
import { ISvnInfo } from "../common/types";

/**
 * Convert a path reported by `svn log --xml` into an absolute working-copy
 * path.
 *
 * `svn log` reports paths relative to the *repository root* (`/trunk/src/a.ts`),
 * but a working copy may be checked out from any subdirectory of that root
 * (`.../branches/feature`). Treating the logged path as relative to the
 * working-copy directory would produce `wc/trunk/src/a.ts`, which usually does
 * not exist.
 *
 * Returns `undefined` when the logged path is outside the working copy: such a
 * file can still be viewed at a revision (via `svn cat`), it just has no local
 * path to show.
 */
export function resolveWorkingCopyPath(
  repoRelativePath: string,
  info: ISvnInfo
): Uri | undefined {
  const checkoutRoot = info.wcInfo?.wcrootAbspath;
  const repoRoot = info.repository?.root;

  if (checkoutRoot === undefined || repoRoot === undefined) {
    return undefined;
  }

  const normalized = repoRelativePath.replace(/\\/g, "/").replace(/^\/+/, "");

  // Repository-root-relative path of the directory the working copy was
  // checked out from, e.g. "branches/feature". `svn info` gives this as `url`.
  const urlPath = Uri.parse(info.url).path.replace(/^\/+/, "");
  const repoRootPath = Uri.parse(repoRoot).path.replace(/^\/+/, "");
  let checkoutRelative = urlPath;

  if (repoRootPath && urlPath.startsWith(repoRootPath + "/")) {
    checkoutRelative = urlPath.slice(repoRootPath.length + 1);
  } else if (repoRootPath && urlPath === repoRootPath) {
    checkoutRelative = "";
  }

  const fromCheckout = path.relative(checkoutRelative, normalized);

  if (
    fromCheckout === "" ||
    fromCheckout === ".." ||
    fromCheckout.startsWith("../")
  ) {
    return undefined;
  }

  const separator = checkoutRoot.includes("\\") ? "\\" : "/";
  return Uri.file(
    checkoutRoot.replace(/[\\/]+$/, "") +
      separator +
      fromCheckout.split("/").join(separator)
  );
}

/**
 * Repository-root-relative path of the working copy itself ("" when the
 * working copy is the repository root).
 */
export function workingCopyRelativePath(info: ISvnInfo): string {
  const repoRoot = info.repository?.root;
  const url = info.url;

  if (repoRoot === undefined || url === undefined) {
    return "";
  }

  const repoRootPath = Uri.parse(repoRoot).path.replace(/^\/+/, "");
  const urlPath = Uri.parse(url).path.replace(/^\/+/, "");

  if (repoRootPath === "") {
    return urlPath;
  }

  if (urlPath === repoRootPath) {
    return "";
  }

  if (urlPath.startsWith(repoRootPath + "/")) {
    return urlPath.slice(repoRootPath.length + 1);
  }

  return "";
}
