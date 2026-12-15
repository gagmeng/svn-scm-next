import * as path from "path";
import { l10n, window } from "vscode";
import { readFile } from "../fs";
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
    if (parsed.alreadyApplied) {
      return "alreadyApplied";
    }
    if (parsed.skipped.length > 0) {
      return "skipped";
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

    const patchFile = uris[0].fsPath;
    const applyLabel = l10n.t("Apply");

    // Preview first: `--dry-run` reports exactly what would happen — files
    // touched and, critically, conflicts — without modifying the working copy.
    let affectedFiles: string[];
    let hunkCount: number;
    try {
      const dryOutput = await repository.applyPatch(patchFile, true);
      const parsed = parsePatchOutput(dryOutput);
      const statuses = parsed.statuses;
      const conflicts = statuses.filter(status => status.conflict);
      hunkCount = countPatchHunks((await readFile(patchFile)).toString("utf8"));
      const reason = noEffectReason(parsed, hunkCount);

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

      affectedFiles = statuses.map(status => status.path);
      const detail =
        affectedFiles.slice(0, 8).join(", ") +
        (affectedFiles.length > 8 ? ` … +${affectedFiles.length - 8}` : "");
      const choice = await window.showInformationMessage(
        conflicts.length > 0
          ? l10n.t(
              "Patch touches {0} file(s), {1} with conflicts: {2}. Apply anyway?",
              statuses.length,
              conflicts.length,
              detail
            )
          : l10n.t(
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
    } catch (error) {
      await handleSvnError(error, "applyPatch", repository.root);
      return;
    }

    try {
      const output = await repository.applyPatch(
        patchFile,
        false,
        affectedFiles.map(file => path.join(repository.workspaceRoot, file))
      );
      // `svn patch` prints one status line per affected path ("U foo.ts", …);
      // reject hunks and conflict summaries must not be counted as files.
      const parsed = parsePatchOutput(output);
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
    } catch (error) {
      await handleSvnError(error, "applyPatch", repository.root);
    }
  }
}
