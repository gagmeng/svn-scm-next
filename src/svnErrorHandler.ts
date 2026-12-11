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
  context: string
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
    case svnErrorCodes.AuthorizationFailed:
      // The retry loop in Repository.retryRun already tried stored credentials
      // and prompted the user. Reaching here means all attempts failed.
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
      // The working copy was deleted or is no longer recognised. The
      // repository will be closed by the caller; no user-facing error needed.
      console.warn(`SVN [${context}]: not a working copy`, error.message);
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
          if (choice) {
            commands.executeCommand("svn.upgrade");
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
