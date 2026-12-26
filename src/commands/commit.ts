import * as path from "path";
import { env, l10n, SourceControlResourceState, Uri, window } from "vscode";
import { isCancellationError } from "../cancellation";
import { PlannedCommit, selectedCommit } from "../helpers/commitPaths";
import { commitWithOutOfDateRecovery } from "../helpers/commitRecovery";
import {
  extractExplorerUris,
  resolveCommitTargets
} from "../helpers/explorerTargets";
import { HookError } from "../helpers/hooks";
import { inputCommitMessage, noChangesToCommit } from "../messages";
import type { Repository } from "../repository";
import SvnError from "../svnError";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

export class Commit extends Command {
  constructor(commandName = "svn.commit") {
    super(commandName);
  }

  public async execute(...resources: any[]) {
    // runByRepository prepares groups in parallel. Opening a panel inside its
    // callback used to close the preceding working copy's panel and lose it.
    const explorerUris = extractExplorerUris(resources);
    if (explorerUris) {
      const groups = await this.runByRepository(
        explorerUris,
        async (repository, uris) => {
          const targets = await resolveCommitTargets(repository, uris);
          if (targets.unversioned.length) {
            window.showWarningMessage(
              l10n.t(
                "{0} is not under version control",
                targets.unversioned
                  .map(uri => path.basename(uri.fsPath))
                  .join(", ")
              )
            );
          } else if (!targets.resources.length) {
            noChangesToCommit();
          }
          return selectedCommit(repository, targets.resources);
        }
      );
      await commitGroups(
        groups.filter(group => group.paths.length),
        "selected"
      );
      return;
    }

    const states = await this.getResourceStates(
      resources as SourceControlResourceState[]
    );
    const selection = new Map(states.map(state => [state.resourceUri, state]));
    const groups = await this.runByRepository(
      [...selection.keys()],
      async (repository, uris: Uri[]) =>
        selectedCommit(
          repository,
          uris.map(uri => selection.get(uri)!)
        )
    );
    await commitGroups(groups, "selected");
  }
}

const active = new WeakSet<Repository>();

/** Both SCM shortcuts and the review panel use the same immutable path plan. */
export async function commitGroups(
  groups: readonly PlannedCommit[],
  mode: "selected" | "allStaged" | "quick"
): Promise<void> {
  if (
    !groups.length ||
    groups.some(group => !group.paths.length || active.has(group.repository))
  ) {
    return;
  }
  for (const { repository } of groups) active.add(repository);
  try {
    const drafts = groups.map(group => group.repository.inputBox.value);
    // Do not use one working copy's draft for a different working copy.
    const initial = drafts.every(value => value === drafts[0]) ? drafts[0] : "";
    const message = await inputCommitMessage(initial, mode !== "quick", groups);
    if (message === undefined) return;

    const batch = groups.length > 1 || mode === "allStaged";
    const results: string[] = [];
    let committed = 0;
    let failed = 0;
    let draftCollision = false;
    for (const group of groups) {
      const { repository, root } = group;
      const box = repository.inputBox;
      try {
        const result = await commitWithOutOfDateRecovery(
          repository,
          () => group.commit(message),
          batch
        );
        if (result?.trim()) {
          // 核对时另写了说明，或提交期间输入了新草稿，都不能清空原稿。
          if (box.value === initial && initial === message) box.value = "";
          committed++;
          results.push(l10n.t("Committed: {0}", root));
          if (!batch) window.showInformationMessage(result);
          continue;
        }
        if (result === undefined) {
          results.push(l10n.t("Skipped: {0}", root));
        } else {
          results.push(l10n.t("Skipped (no changes): {0}", root));
          if (!batch) noChangesToCommit();
        }
      } catch (error) {
        if (isCancellationError(error)) {
          results.push(l10n.t("Skipped: {0}", root));
        } else {
          failed++;
          console.error(error);
          if (batch) {
            const reason =
              error instanceof SvnError
                ? error.stderrFormated || error.stderr || error.message
                : error instanceof Error
                  ? error.message
                  : String(error);
            results.push(l10n.t("Failed: {0} — {1}", root, reason.trim()));
          } else if (error instanceof HookError) {
            window.showErrorMessage(
              l10n.t(
                "Pre-commit check failed ({0}): {1}",
                error.hookName,
                error.message
              )
            );
          } else {
            await handleSvnError(
              error,
              mode === "quick" ? "commitWithMessage" : "commit",
              repository.root
            );
          }
        }
      }
      // Cancelled, update-only and failed attempts all need the reviewed
      // message. Keep unrelated SCM drafts and offer a copy instead of losing one.
      if (!initial && !box.value) box.value = message;
      else if (box.value !== message) draftCollision = true;
    }
    if (!batch && !draftCollision) return;
    const skipped = groups.length - committed - failed;
    const lines = batch
      ? [
          l10n.t(
            "Working copies: {0} committed, {1} skipped, {2} failed.",
            committed,
            skipped,
            failed
          ),
          ...results
        ]
      : [];
    if (failed || skipped)
      lines.push(l10n.t("Review the remaining paths before retrying."));
    if (draftCollision) lines.push(l10n.t("Existing SCM drafts were kept."));
    const copy = l10n.t("Copy commit message");
    const notify = failed
      ? window.showWarningMessage
      : window.showInformationMessage;
    void notify(lines.join("\n"), ...(draftCollision ? [copy] : [])).then(
      choice => {
        if (choice === copy) return env.clipboard.writeText(message);
        return undefined;
      }
    );
  } finally {
    for (const { repository } of groups) active.delete(repository);
  }
}
