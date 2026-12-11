import { l10n, window } from "vscode";
import { Command } from "./command";
import { Repository } from "../repository";

export class ShelveList extends Command {
  constructor() {
    super("svn.shelveList", { repository: true });
  }

  public async execute(repository: Repository) {
    let shelves: string[];
    try {
      shelves = await repository.listShelves();
    } catch (error: unknown) {
      console.error(error);
      window.showErrorMessage(
        l10n.t("Unable to list shelves: {0}", String(error))
      );
      return;
    }

    if (shelves.length === 0) {
      window.showInformationMessage(l10n.t("No shelved changes found."));
      return;
    }

    const items: Array<{
      label: string;
      description: string;
      action: "unshelve" | "delete";
    }> = shelves.map(name => ({
      label: name,
      description: "",
      action: "unshelve"
    }));

    items.push({
      label: l10n.t("$(trash) Delete a shelve..."),
      description: "",
      action: "delete"
    });

    const pick = await window.showQuickPick(items, {
      placeHolder: l10n.t("Select a shelve to restore, or delete one")
    });

    if (!pick) {
      return;
    }

    if (pick.action === "delete") {
      const toDelete = await window.showQuickPick(shelves, {
        placeHolder: l10n.t("Select a shelve to permanently delete")
      });
      if (!toDelete) {
        return;
      }
      const confirm = await window.showWarningMessage(
        l10n.t("Permanently delete shelve '{0}'?", toDelete),
        { modal: true },
        l10n.t("Delete")
      );
      if (confirm) {
        try {
          await repository.dropShelve(toDelete);
          window.showInformationMessage(
            l10n.t("Deleted shelve '{0}'.", toDelete)
          );
        } catch (error: unknown) {
          console.error(error);
          window.showErrorMessage(
            l10n.t("Failed to delete shelve: {0}", String(error))
          );
        }
      }
      return;
    }

    // Unshelve the selected item
    try {
      await repository.unshelve(pick.label);
      window.showInformationMessage(
        l10n.t("Unshelved '{0}' successfully.", pick.label)
      );
    } catch (error: unknown) {
      console.error(error);
      window.showErrorMessage(l10n.t("Unshelve failed: {0}", String(error)));
    }
  }
}
