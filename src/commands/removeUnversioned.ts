import { Repository } from "../repository";
import { Command } from "./command";
import { window, l10n } from "vscode";

export class RemoveUnversioned extends Command {
  constructor() {
    super("svn.removeUnversioned", { repository: true });
  }

  public async execute(repository: Repository) {
    const answer = await window.showWarningMessage(
      l10n.t(
        "Are you sure? This will remove all unversioned files except for ignored."
      ),
      { modal: true },
      "Yes",
      "No"
    );
    if (answer !== "Yes") {
      return;
    }
    await repository.removeUnversioned();
  }
}
