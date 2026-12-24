import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { IFileStatus, Status } from "../common/types";
import type { Repository } from "../repository";
import { fixPegRevision, isDescendant, normalizePath } from "../util";

function absoluteStatusPath(repository: Repository, filePath: string): string {
  return path.resolve(repository.workspaceRoot, filePath);
}

function missingFromCachedModel(
  repository: Repository,
  selected: readonly string[]
): string[] {
  const groups = [
    repository.changes,
    repository.stagedChanges,
    repository.conflicts,
    ...[...(repository.changelists?.values() ?? [])]
  ];
  const found: string[] = [];
  for (const group of groups) {
    for (const resource of group.resourceStates) {
      if (resource.type !== Status.MISSING) {
        continue;
      }
      const file = resource.resourceUri.fsPath;
      if (selected.some(parent => isDescendant(parent, file))) {
        found.push(file);
      }
    }
  }
  return found;
}

/**
 * Missing entries (deleted from disk but still versioned) covered by the
 * selected Explorer targets.
 *
 * A missing folder reports itself and every descendant as `missing` in the
 * recursive status scan; only the outermost path is kept because exporting
 * the folder already reproduces the whole committed tree. When the live
 * status query was unavailable, fall back to the cached SCM model, which
 * still lists `missing` resources.
 */
export function collectMissingPaths(
  repository: Repository,
  selected: readonly string[],
  statusByPath?: ReadonlyMap<string, IFileStatus>
): string[] {
  const selectedPaths = selected.map(file => path.resolve(file));
  if (selectedPaths.length === 0) {
    return [];
  }

  let found: string[];
  if (statusByPath) {
    found = [];
    for (const status of statusByPath.values()) {
      if (status.status !== Status.MISSING) {
        continue;
      }
      const absolute = absoluteStatusPath(repository, status.path);
      if (selectedPaths.some(parent => isDescendant(parent, absolute))) {
        found.push(absolute);
      }
    }
  } else {
    found = missingFromCachedModel(repository, selectedPaths);
  }

  const unique = new Map<string, string>();
  for (const file of found) {
    unique.set(normalizePath(file), path.resolve(file));
  }

  const sorted = [...unique.values()].sort(
    (left, right) => left.length - right.length
  );
  const collapsed: string[] = [];
  for (const candidate of sorted) {
    if (collapsed.some(parent => isDescendant(parent, candidate))) {
      continue;
    }
    collapsed.push(candidate);
  }
  return collapsed;
}

function safeRelativePath(workspaceRoot: string, target: string): string {
  const relative = path.relative(workspaceRoot, target);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return path.basename(target);
  }
  return relative;
}

/**
 * Build the unified deletion patch for working-copy entries that are missing
 * on disk.
 *
 * `svn diff` does not report missing entries at all (it silently skips them,
 * even inside a selected folder that also has modified files). Comparing the
 * committed `BASE` tree — exported from the working copy, which still knows
 * the deleted files' pristine content — against an empty directory produces
 * the same deletion hunks TortoiseSVN shows. The temporary export tree is
 * removed before returning.
 */
export async function buildMissingBasePatch(
  repository: Repository,
  missingPaths: readonly string[]
): Promise<string> {
  if (missingPaths.length === 0) {
    return "";
  }

  const tempRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "svn-missing-base-")
  );
  try {
    const oldRoot = path.join(tempRoot, "old");
    const emptyRoot = path.join(tempRoot, "empty");
    await fs.mkdir(oldRoot, { recursive: true });
    await fs.mkdir(emptyRoot, { recursive: true });

    for (const target of missingPaths) {
      const relative = safeRelativePath(repository.workspaceRoot, target);
      const destination = path.join(oldRoot, relative);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await repository.repository.exec([
        "export",
        "-q",
        "-r",
        "BASE",
        fixPegRevision(target),
        fixPegRevision(destination)
      ]);
    }

    const result = await repository.repository.exec([
      "diff",
      "--internal-diff",
      `--old=${fixPegRevision(oldRoot)}`,
      `--new=${fixPegRevision(emptyRoot)}`
    ]);
    return result.stdout;
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Join several `svn diff` outputs into one patch preview, ensuring a newline
 * separates them even when a diff implementation omits its trailing newline.
 */
export function combinePatchTexts(parts: readonly string[]): string {
  return parts
    .filter(part => part.trim().length > 0)
    .map(part => (part.endsWith("\n") ? part : `${part}\n`))
    .join("");
}
