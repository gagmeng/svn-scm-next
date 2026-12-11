import { l10n, window } from "vscode";
import { Command } from "./command";
import { Repository } from "../repository";

export class Unshelve extends Command {
  constructor() {
    super("svn.unshelve", { repository: true });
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

    const pick = await window.showQuickPick(shelves, {
      placeHolder: l10n.t("Select a shelve to restore")
    });

    if (!pick) {
      return;
    }

    try {
      await repository.unshelve(pick);
      window.showInformationMessage(
        l10n.t("Unshelved '{0}' successfully.", pick)
      );
    } catch (error: unknown) {
      console.error(error);
      window.showErrorMessage(l10n.t("Unshelve failed: {0}", String(error)));
    }
  }
}
