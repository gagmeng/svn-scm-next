import { l10n, window } from "vscode";
import { isCancellationError } from "../cancellation";
import { svnErrorCodes } from "../svn";
import SvnError from "../svnError";
import { handleSvnError } from "../svnErrorHandler";
import type { Repository } from "../repository";
import { configuration } from "./configuration";

export type OutOfDateRecovery =
  /** Update succeeded: retry the commit once. */
  | "retry"
  /** Update succeeded and the user chose not to retry. */
  | "updated"
  /** User dismissed the prompt or cancelled the update. */
  | "cancelled";

/**
 * True when a commit failed because the working copy is behind the server
 * (`svn: E155011 ... is out of date`, `E160028` on SVN 1.9+, `E170004` on
 * older clients). The raw stderr is checked as well because the same failure
 * can be wrapped in different outer codes depending on the SVN version.
 */
export function isOutOfDateError(error: unknown): error is SvnError {
  if (!(error instanceof SvnError)) {
    return false;
  }

  if (
    error.svnErrorCode === svnErrorCodes.OutOfDate ||
    error.svnErrorCode === svnErrorCodes.OutOfDateFile ||
    error.svnErrorCode === svnErrorCodes.OutOfDateItem
  ) {
    return true;
  }

  return /out of date/i.test(
    `${error.stderrFormated ?? ""}\n${error.stderr ?? ""}`
  );
}

/**
 * Offer to update the working copy after an out-of-date commit. Returns
 * `undefined` when the error is not an out-of-date failure, so callers can
 * route it through the normal error handler.
 *
 * The caller performs the update (with the same ignore-externals policy as
 * the regular Update command) and, when `"retry"` is returned, retries its own
 * commit exactly once. `"updated"` means the working copy is now current but
 * the user only wanted the update.
 */
export async function offerUpdateForOutOfDateCommit(
  repository: Repository,
  error: unknown,
  batch = false
): Promise<OutOfDateRecovery | undefined> {
  if (!isOutOfDateError(error)) {
    return undefined;
  }

  const retryLabel = l10n.t("Update and Retry");
  const updateOnlyLabel = l10n.t("Update Only");
  // VS Code 会为模态框提供取消按钮，关闭或按 Esc 也按取消处理。
  const choice = await window.showWarningMessage(
    l10n.t(
      "Commit failed because the working copy is out of date. Update first and retry the commit?"
    ),
    { modal: true, ...(batch ? { detail: repository.workspaceRoot } : {}) },
    retryLabel,
    updateOnlyLabel
  );

  if (choice !== retryLabel && choice !== updateOnlyLabel) {
    return "cancelled";
  }

  const ignoreExternals = configuration.get<boolean>(
    "update.ignoreExternals",
    true
  );

  try {
    await repository.updateRevision(ignoreExternals, true);
  } catch (updateError: unknown) {
    if (isCancellationError(updateError)) {
      window.showInformationMessage(l10n.t("Update cancelled."));
    } else if (batch) {
      // A failed update is a failed group, not a user-requested skip.
      throw updateError;
    } else {
      await handleSvnError(updateError, "update", repository.root);
    }
    return "cancelled";
  }

  if (choice === updateOnlyLabel) {
    window.showInformationMessage(
      l10n.t("Working copy updated. Review your changes and commit again.")
    );
    return "updated";
  }

  return "retry";
}

/**
 * Run a commit attempt with out-of-date recovery: when `attempt` fails with
 * an out-of-date error, offer the update prompt and, if the user chose
 * "Update and Retry", perform the update and retry exactly once.
 *
 * Returns the commit result, or `undefined` when the user cancelled or only
 * updated (nothing more should be shown as an error). Any other failure —
 * and a second out-of-date failure — is rethrown for the normal error path.
 */
export async function commitWithOutOfDateRecovery(
  repository: Repository,
  attempt: () => Promise<string>,
  batch = false
): Promise<string | undefined> {
  try {
    return await attempt();
  } catch (error: unknown) {
    const recovery = await offerUpdateForOutOfDateCommit(
      repository,
      error,
      batch
    );
    if (recovery === undefined) {
      throw error;
    }
    if (recovery !== "retry") {
      return undefined;
    }
    return await attempt();
  }
}
