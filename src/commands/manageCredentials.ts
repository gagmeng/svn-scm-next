import { l10n, window } from "vscode";
import { Repository } from "../repository";
import { Command } from "./command";

interface AccountPickItem {
  label: string;
  account?: string;
  clearAll?: boolean;
}

/**
 * Manage the credentials stored in VS Code's SecretStorage for this
 * repository: review which accounts are saved and delete them. Passwords are
 * never displayed — only account names.
 */
export class ManageCredentials extends Command {
  constructor() {
    super("svn.manageCredentials", { repository: true });
  }

  public async execute(repository: Repository) {
    const accounts = await repository.loadStoredAuths();

    if (accounts.length === 0) {
      window.showInformationMessage(
        l10n.t("No stored credentials for this repository.")
      );
      return;
    }

    const items: AccountPickItem[] = [
      {
        label: l10n.t("Remove ALL stored credentials"),
        clearAll: true
      },
      ...accounts.map(c => ({
        label: c.account,
        account: c.account,
        description: l10n.t("password stored")
      }))
    ];

    const selected = await window.showQuickPick(items, {
      canPickMany: true,
      placeHolder: l10n.t("Select credentials to remove")
    });

    if (!selected || selected.length === 0) {
      return;
    }

    if (selected.some(item => item.clearAll)) {
      await repository.clearAuths();
      window.showInformationMessage(
        l10n.t("All stored credentials for this repository were removed.")
      );
      return;
    }

    let removed = 0;
    for (const item of selected) {
      if (item.account && (await repository.removeAuth(item.account))) {
        removed++;
      }
    }

    if (removed > 0) {
      window.showInformationMessage(
        l10n.t("Removed {0} stored credential(s).", removed)
      );
    }
  }
}
