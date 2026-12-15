import { Uri, window, l10n } from "vscode";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

interface LockActionPick {
  label: string;
  detail?: string;
  action: "lock" | "steal" | "unlock" | "break";
}

/**
 * Lock management for one file: show who holds the SVN file lock (owner,
 * date, comment) and offer the matching operations — lock, steal (`lock
 * --force`), unlock, break (`unlock --force`).
 */
export class ManageLocks extends Command {
  constructor() {
    super("svn.manageLocks");
  }

  public async execute(resourceUri?: Uri) {
    let uri: Uri | undefined = resourceUri;

    if (!uri) {
      uri = this.getUriFromActiveTab();
    }

    if (!uri) {
      uri = window.activeTextEditor?.document.uri;
    }

    if (!uri) {
      window.showErrorMessage(l10n.t("No file is currently open"));
      return;
    }

    if (uri.scheme !== "file") {
      window.showErrorMessage(
        l10n.t("Can only manage locks on files from the file system")
      );
      return;
    }

    await this.runByRepository(uri, async (repository, resource) => {
      if (!repository) {
        return;
      }

      const filePath = resource.fsPath;

      let lock:
        | { owner?: string; created?: string; comment?: string }
        | undefined;
      try {
        const info = await repository.getInfo(filePath);
        lock = info.lock;
      } catch (error) {
        await handleSvnError(error, "lock", repository.root);
        return;
      }

      const picks: LockActionPick[] = [];

      if (lock?.owner) {
        picks.push(
          { label: l10n.t("Unlock"), action: "unlock" },
          {
            label: l10n.t("Break Lock (force unlock)"),
            detail: l10n.t("Breaks a lock held by someone else"),
            action: "break"
          }
        );
      } else {
        picks.push(
          { label: l10n.t("Lock"), action: "lock" },
          {
            label: l10n.t("Steal Lock (force lock)"),
            detail: l10n.t("Takes over a lock held elsewhere"),
            action: "steal"
          }
        );
      }

      const placeHolder = lock?.owner
        ? l10n.t(
            "Locked by {0} at {1}{2}",
            lock.owner,
            lock.created ?? "",
            lock.comment ? `: ${lock.comment}` : ""
          )
        : l10n.t("Not locked: {0}", filePath);

      const selected = await window.showQuickPick(picks, { placeHolder });
      if (!selected) {
        return;
      }

      try {
        switch (selected.action) {
          case "lock":
            await repository.lock([filePath]);
            window.showInformationMessage(
              l10n.t("Successfully locked {0}", filePath)
            );
            break;
          case "steal":
            await repository.lock([filePath], undefined, true);
            window.showInformationMessage(
              l10n.t("Successfully locked {0} (force)", filePath)
            );
            break;
          case "unlock":
            await repository.unlock([filePath]);
            window.showInformationMessage(
              l10n.t("Successfully unlocked {0}", filePath)
            );
            break;
          case "break":
            await repository.unlock([filePath], true);
            window.showInformationMessage(
              l10n.t("Successfully unlocked {0} (force)", filePath)
            );
            break;
        }
      } catch (error) {
        await handleSvnError(error, "lock", repository.root);
      }
    });
  }
}
