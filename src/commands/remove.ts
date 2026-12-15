import { SourceControlResourceState, window, l10n } from "vscode";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

export class Remove extends Command {
  constructor() {
    super("svn.remove");
  }

  public async execute(...resourceStates: SourceControlResourceState[]) {
    const selection = await this.getResourceStates(resourceStates);

    if (selection.length === 0) {
      return;
    }

    let keepLocal: boolean;
    const answer = await window.showWarningMessage(
      l10n.t("Would you like to keep a local copy of the files?"),
      { modal: true },
      "Yes",
      "No"
    );

    if (!answer) {
      return;
    }

    if (answer === "Yes") {
      keepLocal = true;
    } else {
      keepLocal = false;
    }

    const uris = selection.map(resource => resource.resourceUri);

    await this.runByRepository(uris, async (repository, resources) => {
      if (!repository) {
        return;
      }

      const paths = resources.map(resource => resource.fsPath);

      try {
        await repository.removeFiles(paths, keepLocal);
      } catch (error) {
        await handleSvnError(error, "remove", repository.root);
      }
    });
  }
}
