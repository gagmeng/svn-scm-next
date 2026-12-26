import { l10n } from "vscode";
import { confirmAction } from "../input/confirm";
import { Repository } from "../repository";
import { Command } from "./command";

export class RemoveUnversioned extends Command {
  constructor() {
    super("svn.removeUnversioned", { repository: true });
  }

  public async execute(repository: Repository) {
    const confirmed = await confirmAction(
      l10n.t(
        "Delete all unversioned files and folders in the working copy at {0}, except ignored items? This cannot be undone.",
        repository.workspaceRoot
      ),
      l10n.t("Delete all unversioned items")
    );
    if (confirmed) await repository.removeUnversioned();
  }
}
