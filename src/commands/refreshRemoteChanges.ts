import { isCancellationError } from "../cancellation";
import type { Repository } from "../repository";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

/** Explicit checks are awaited even with automatic polling disabled. */
export async function refreshRemoteChanges(
  repository: Repository
): Promise<void> {
  try {
    await repository.refreshRemoteChangesNow();
  } catch (error) {
    if (!isCancellationError(error)) {
      await handleSvnError(
        error,
        "refreshRemoteChanges",
        repository.workspaceRoot
      );
    }
  }
}

export class RefreshRemoteChanges extends Command {
  constructor() {
    super("svn.refreshRemoteChanges", { repository: true });
  }

  public execute(repository: Repository) {
    return refreshRemoteChanges(repository);
  }
}
