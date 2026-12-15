import { CancellationError } from "vscode";
import { svnErrorCodes } from "./svn";

/**
 * True when an operation ended because the user cancelled it.
 *
 * Cancellation surfaces in two shapes: VS Code's progress/window APIs reject
 * with `CancellationError` (message "Canceled"), while an aborted SVN process
 * throws `SvnError` with `svnErrorCode: ECANCELLED` (message "was cancelled").
 * Matching only one spelling (or only the word "cancelled") misses the other
 * and turns a deliberate cancel into an error dialog.
 */
export function isCancellationError(error: unknown): boolean {
  if (error instanceof CancellationError) {
    return true;
  }
  if (typeof error === "object" && error !== null) {
    if ("svnErrorCode" in error) {
      const code = (error as { svnErrorCode?: unknown }).svnErrorCode;
      if (code === svnErrorCodes.Cancelled) {
        return true;
      }
    }
    if ("name" in error) {
      const name = (error as { name?: unknown }).name;
      if (name === "Canceled" || name === "CancellationError") {
        return true;
      }
    }
  }
  if (error instanceof Error) {
    return /cancel(l)?ed/i.test(error.message);
  }
  return false;
}
