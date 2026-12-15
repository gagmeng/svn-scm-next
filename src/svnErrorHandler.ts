import { commands, l10n, window } from "vscode";
import { svnErrorCodes } from "./svn";
import SvnError from "./svnError";
import { HookError } from "./helpers/hooks";

/**
 * Centralised error handling for SVN operations.
 *
 * Previously each command handled errors ad-hoc: some logged to console, some
 * showed a raw stderr dump, some swallowed errors silently. This module maps
 * known SVN error codes to actionable user messages and keeps the console
 * noise down for expected failures.
 */
export async function handleSvnError(
  error: unknown,
  context: string,
  /** Working-copy root, when known: needed by the "upgrade" action below. */
  workspaceRoot?: string
): Promise<void> {
  if (error instanceof HookError) {
    window.showErrorMessage(
      l10n.t("Hook {0} failed: {1}", error.hookName, error.message)
    );
    return;
  }

  if (!(error instanceof SvnError)) {
    console.error(`SVN [${context}]:`, error);
    window.showErrorMessage(l10n.t("SVN operation failed: {0}", String(error)));
    return;
  }

  const code = error.svnErrorCode;

  switch (code) {
    case svnErrorCodes.Cancelled:
      // The user asked for this: nothing failed, so say nothing.
      break;

    case svnErrorCodes.AuthorizationFailed:
      // `Repository.retryRun` already tried every stored credential and
      // prompted up to MAX_AUTH_PROMPTS times. Reaching here means either all
      // attempts failed or the user dismissed the prompt, so a short message is
      // enough; the raw stderr is only useful in the log.
      console.warn(`SVN [${context}]:`, error.stderrFormated || error.message);
      window.showErrorMessage(
        l10n.t("SVN authentication failed. Please check your credentials.")
      );
      break;

    case svnErrorCodes.RepositoryIsLocked:
      window
        .showWarningMessage(
          l10n.t("Working copy is locked. Run 'SVN: Cleanup' to resolve this."),
          l10n.t("Run Cleanup")
        )
        .then(choice => {
          if (choice) {
            commands.executeCommand("svn.cleanup");
          }
        });
      break;

    case svnErrorCodes.NotASvnRepository:
      // `Repository.run` closes the repository only when the working-copy
      // directory itself is gone; if the folder still exists the operation
      // just failed and the user would otherwise see nothing at all.
      console.warn(`SVN [${context}]: not a working copy`, error.message);
      window.showWarningMessage(
        l10n.t(
          "This folder is no longer an SVN working copy. Reopen the repository to continue."
        )
      );
      break;

    case svnErrorCodes.TimedOut:
      window.showErrorMessage(
        l10n.t(
          "SVN operation timed out. Check your network connection or working copy state."
        )
      );
      break;

    case svnErrorCodes.WorkingCopyIsTooOld:
      window
        .showWarningMessage(
          l10n.t(
            "Working copy format is too old. Run 'SVN: Upgrade' to upgrade it."
          ),
          l10n.t("Upgrade")
        )
        .then(choice => {
          // `svn.upgrade` silently does nothing without a folder path, and
          // `error.svnCommand` holds the sub-command name ("update"), not a
          // path, so the root has to come from the caller.
          if (choice && workspaceRoot) {
            commands.executeCommand("svn.upgrade", workspaceRoot);
          }
        });
      break;

    default: {
      const message = error.stderrFormated || error.stderr || error.message;
      console.error(`SVN [${context}]:`, message);
      window.showErrorMessage(message);
      break;
    }
  }
}
