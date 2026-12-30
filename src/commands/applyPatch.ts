import * as path from "path";
import { promises as fs } from "original-fs";
import * as tmp from "tmp";
import { l10n, window } from "vscode";
import { Status } from "../common/types";
import { isDescendant } from "../util";
import { isChangedStatus } from "../helpers/explorerTargets";
import {
  countPatchHunks,
  isPatchFullyApplied,
  ParsedPatchOutput,
  parsePatchOutput
} from "../patchOutput";
import { Repository } from "../repository";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

type NoEffectReason = "alreadyApplied" | "skipped" | "nothing" | undefined;

function noEffectReason(
  parsed: ParsedPatchOutput,
  hunkCount: number
): NoEffectReason {
  if (parsed.statuses.length === 0) {
    if (parsed.skipped.length > 0) {
      return "skipped";
    }
    if (parsed.alreadyApplied) {
      return "alreadyApplied";
    }
    // `svn patch` exits 0 with no output for an empty/invalid patch, and for
    // a property patch whose changes are already in the working copy.
    return "nothing";
  }
  if (isPatchFullyApplied(parsed, hunkCount)) {
    return "alreadyApplied";
  }
  return undefined;
}

/** 只核对预检报告的目标，不能把整个工作副本或其他目录交给 diff。 */
async function patchTargets(root: string, files: string[], filesOnly: boolean) {
  const realRoot = await fs.realpath(root);
  const paths: string[] = [];
  for (const file of new Set(files)) {
    const target = path.resolve(root, file);
    const relative = path.relative(root, target);
    if (
      !relative ||
      relative.startsWith("-") ||
      !isDescendant(root, target) ||
      !isDescendant(realRoot, await fs.realpath(target)) ||
      (filesOnly && !(await fs.lstat(target)).isFile())
    )
      return undefined;
    paths.push(target);
  }
  return paths;
}

/** U 只说明补丁可应用，不能证明目标没有其他本地修改。 */
async function localPatchState(repository: Repository, files: string[]) {
  try {
    const targets = await patchTargets(repository.workspaceRoot, files, false);
    if (!targets?.length) return "unknown";
    const statuses = await repository.getStatusForPaths(targets, "empty");
    if (statuses.some(isChangedStatus)) return "modified";
    // 非受控、外部或不完整的条目不属于可确认干净的版本化目标。
    return statuses.every(
      s => s.status === Status.NORMAL || s.status === Status.NONE
    )
      ? "clean"
      : "unknown";
  } catch {
    return "unknown";
  }
}

/** 纯追加重放可能没有已应用提示。只有完整差异逐字节匹配才自动跳过。 */
export async function matchesWorkingCopyPatch(
  repository: Pick<Repository, "workspaceRoot" | "patchBuffer">,
  files: string[],
  patch: Buffer
): Promise<boolean> {
  if (!files.length || !patch.length) return false;
  try {
    const paths = await patchTargets(repository.workspaceRoot, files, true);
    return !!paths && patch.equals(await repository.patchBuffer(paths));
  } catch {
    // 无法比较不代表补丁未应用，交给用户明确确认。
    return false;
  }
}

export class ApplyPatch extends Command {
  constructor() {
    super("svn.applyPatch", { repository: true });
  }

  public async execute(repository: Repository) {
    const uris = await window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      openLabel: l10n.t("Apply Patch"),
      filters: {
        [l10n.t("Patch files")]: ["patch", "diff"],
        [l10n.t("All files")]: ["*"]
      }
    });

    if (!uris || uris.length === 0) {
      return;
    }

    // 预检、确认和实际应用共用同一份原始字节。原文件可能在对话框打开时被重新生成。
    let snapshot: tmp.FileResultNoFd | undefined;
    try {
      snapshot = tmp.fileSync({
        prefix: "svn-patch-",
        discardDescriptor: true
      });
      const patchFile = snapshot.name;
      const patch = await fs.readFile(uris[0].fsPath);
      await fs.writeFile(patchFile, patch);
      const dryOutput = await repository.applyPatch(patchFile, true);
      const parsed = parsePatchOutput(dryOutput);
      const statuses = parsed.statuses;
      const conflicts = statuses.filter(status => status.conflict);
      const hunkCount = countPatchHunks(patch.toString("utf8"));
      const affectedFiles = statuses.map(status => status.path);
      let reason = noEffectReason(parsed, hunkCount);
      const merged =
        parsed.alreadyApplied || statuses.some(s => s.status.includes("G"));
      const updates = statuses.filter(s => s.status.includes("U"));
      const local =
        !reason && !merged && !conflicts.length && updates.length
          ? await localPatchState(
              repository,
              updates.map(s => s.path)
            )
          : undefined;
      if (
        !reason &&
        (merged || local === "modified") &&
        hunkCount > 0 &&
        !parsed.skipped.length &&
        statuses.every(s => /^[UG]+$/.test(s.status)) &&
        (await matchesWorkingCopyPatch(repository, affectedFiles, patch))
      ) {
        reason = "alreadyApplied";
      }

      if (reason !== undefined) {
        if (reason === "alreadyApplied") {
          window.showInformationMessage(
            l10n.t("Patch has already been applied; nothing to do.")
          );
        } else if (reason === "skipped") {
          window.showWarningMessage(
            l10n.t(
              "Patch target(s) not found in the working copy: {0}",
              parsed.skipped.join(", ")
            )
          );
        } else {
          window.showInformationMessage(
            l10n.t("Patch contains no applicable changes.")
          );
        }
        return;
      }

      const detail =
        affectedFiles.slice(0, 8).join(", ") +
        (affectedFiles.length > 8 ? ` … +${affectedFiles.length - 8}` : "");
      const warnings: string[] = [];
      if (parsed.skipped.length) {
        warnings.push(
          l10n.t(
            "Patch target(s) not found in the working copy: {0}",
            parsed.skipped.join(", ")
          )
        );
      }
      if (conflicts.length) {
        warnings.push(
          l10n.t(
            "Patch touches {0} file(s), {1} with conflicts: {2}. Apply anyway?",
            statuses.length,
            conflicts.length,
            detail
          )
        );
      }
      if (local === "unknown") {
        warnings.push(
          l10n.t(
            "Could not verify local changes for these patch targets: {0}",
            detail
          )
        );
      } else if (merged || local === "modified") {
        warnings.push(
          l10n.t(
            "Some changes may already be present. Applying again could duplicate content. Review these files before continuing: {0}",
            detail
          )
        );
      }
      const applyLabel = warnings.length
        ? l10n.t("Apply Anyway")
        : l10n.t("Apply");
      const choice = warnings.length
        ? await window.showWarningMessage(
            warnings.join("\n"),
            { modal: true },
            applyLabel
          )
        : await window.showInformationMessage(
            l10n.t(
              "Patch applies cleanly to {0} file(s): {1}. Apply?",
              statuses.length,
              detail
            ),
            { modal: true },
            applyLabel
          );
      if (choice !== applyLabel) {
        return;
      }

      const output = await repository.applyPatch(
        patchFile,
        false,
        affectedFiles.map(file => path.join(repository.workspaceRoot, file))
      );
      reportPatchResult(parsePatchOutput(output), hunkCount);
    } catch (error) {
      await handleSvnError(error, "applyPatch", repository.root);
    } finally {
      snapshot?.removeCallback();
    }
  }
}

function reportPatchResult(parsed: ParsedPatchOutput, hunkCount: number) {
  // 确认期间工作副本仍可能改变；退出码为 0 不代表没有跳过或冲突。
  const conflicts = parsed.statuses.filter(status => status.conflict);
  const issues: string[] = [];
  if (parsed.skipped.length) {
    issues.push(
      l10n.t(
        "Patch target(s) not found in the working copy: {0}",
        parsed.skipped.join(", ")
      )
    );
  }
  if (conflicts.length) {
    issues.push(
      l10n.t(
        "Patch conflicts in: {0}",
        conflicts.map(status => status.path).join(", ")
      )
    );
  }
  if (issues.length) {
    window.showWarningMessage(issues.join("\n"));
    return;
  }
  const reason = noEffectReason(parsed, hunkCount);
  if (reason === "alreadyApplied" || reason === "nothing") {
    window.showInformationMessage(
      reason === "alreadyApplied"
        ? l10n.t("Patch has already been applied; nothing to do.")
        : l10n.t("Patch contains no applicable changes.")
    );
    return;
  }
  window.showInformationMessage(
    l10n.t("Patch applied: {0} file(s) affected", parsed.statuses.length)
  );
}
