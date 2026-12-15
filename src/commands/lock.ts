import { Uri, window, l10n } from "vscode";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

export class Lock extends Command {
  constructor() {
    super("svn.lock");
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
        l10n.t("Can only lock files from the file system")
      );
      return;
    }

    await this.runByRepository(uri, async (repository, resource) => {
      if (!repository) {
        return;
      }

      const path = resource.fsPath;

      try {
        await repository.lock([path]);
        window.showInformationMessage(l10n.t("Successfully locked {0}", path));
      } catch (error) {
        await handleSvnError(error, "lock");
      }
    });
  }
}
