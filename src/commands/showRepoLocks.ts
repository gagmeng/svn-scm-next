import * as path from "path";
import { commands, l10n, Uri, window } from "vscode";
import { Repository } from "../repository";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

/**
 * Repository-wide lock view: scan `svn status --show-updates` for entries
 * whose repository side carries a lock, list holder/date/comment, and offer
 * to break a lock (`unlock --force`) or open the locked file.
 */
export class ShowRepoLocks extends Command {
  constructor() {
    super("svn.showRepoLocks", { repository: true });
  }

  public async execute(repository: Repository) {
    let locks: Array<{
      path: string;
      owner?: string;
      created?: string;
      comment?: string;
    }>;
    try {
      locks = await repository.listRepoLocks();
    } catch (error) {
      await handleSvnError(error, "status", repository.root);
      return;
    }

    if (locks.length === 0) {
      window.showInformationMessage(
        l10n.t("No file locks held on the repository.")
      );
      return;
    }

    const pick = await window.showQuickPick(
      locks.map(lock => ({
        label: lock.path,
        description: lock.owner
          ? l10n.t("locked by {0}", lock.owner)
          : undefined,
        detail: [
          lock.created ? l10n.t("since {0}", lock.created) : "",
          lock.comment ?? ""
        ]
          .filter(Boolean)
          .join(" — "),
        lock
      })),
      {
        placeHolder: l10n.t(
          "{0} file(s) locked on the repository",
          locks.length
        )
      }
    );
    if (!pick) {
      return;
    }

    const action = await window.showQuickPick(
      [
        {
          label: l10n.t("Break Lock (force unlock)"),
          description: l10n.t("Force-release the lock held by someone else"),
          action: "break" as const
        },
        {
          label: l10n.t("Open File"),
          action: "open" as const
        }
      ],
      { placeHolder: pick.label }
    );
    if (!action) {
      return;
    }

    if (action.action === "open") {
      await commands.executeCommand(
        "vscode.open",
        Uri.file(path.join(repository.workspaceRoot, pick.lock.path))
      );
      return;
    }

    const confirm = await window.showWarningMessage(
      l10n.t(
        "Break the lock on {0} held by {1}? Their uncommitted work can no longer be committed until they re-lock.",
        pick.lock.path,
        pick.lock.owner ?? l10n.t("unknown")
      ),
      { modal: true },
      l10n.t("Break Lock")
    );
    if (confirm !== l10n.t("Break Lock")) {
      return;
    }

    try {
      await repository.unlock(
        [path.join(repository.workspaceRoot, pick.lock.path)],
        true
      );
      window.showInformationMessage(
        l10n.t("Lock on {0} broken.", pick.lock.path)
      );
    } catch (error) {
      await handleSvnError(error, "unlock", repository.root);
    }
  }
}
