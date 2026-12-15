import { Uri, window, l10n } from "vscode";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

export class Unlock extends Command {
  constructor() {
    super("svn.unlock");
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
        l10n.t("Can only unlock files from the file system")
      );
      return;
    }

    await this.runByRepository(uri, async (repository, resource) => {
      if (!repository) {
        return;
      }

      const path = resource.fsPath;

      try {
        await repository.unlock([path]);
        window.showInformationMessage(
          l10n.t("Successfully unlocked {0}", path)
        );
      } catch (error) {
        await handleSvnError(error, "unlock", repository.root);
      }
    });
  }
}
