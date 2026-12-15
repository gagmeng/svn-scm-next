import { commands, env, Uri, window, l10n } from "vscode";
import { SourceControlManager } from "../source_control_manager";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

export class CopyPermalink extends Command {
  constructor() {
    super("svn.copyPermalink");
  }

  public async execute(): Promise<void> {
    let fileUri: Uri | undefined = this.getUriFromActiveTab();

    if (!fileUri) {
      fileUri = window.activeTextEditor?.document.uri;
    }

    if (!fileUri) {
      window.showErrorMessage(l10n.t("No file is currently open"));
      return;
    }
    if (fileUri.scheme !== "file") {
      window.showErrorMessage(l10n.t("File is not a local file"));
      return;
    }

    const filePath = fileUri.fsPath;

    const sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      ""
    )) as SourceControlManager;

    const repository = await sourceControlManager.getRepositoryFromUri(fileUri);
    if (!repository) {
      window.showErrorMessage(l10n.t("File is not in an SVN repository"));
      return;
    }

    try {
      const info = await repository.getInfo(filePath);

      if (!info || !info.url || !info.commit || !info.commit.revision) {
        window.showErrorMessage(
          l10n.t("Could not retrieve SVN information for this file")
        );
        return;
      }

      const revision = info.commit.revision;
      const permalink = `${info.url}?p=${revision}&r=${revision}`;

      const clipboard = (env as any).clipboard;
      if (clipboard === undefined) {
        window.showErrorMessage(
          l10n.t("Clipboard is supported in VS Code 1.30 and newer")
        );
        return;
      }

      await clipboard.writeText(permalink);
      window.showInformationMessage(
        l10n.t("Permalink copied to clipboard (revision {0})", revision)
      );
    } catch (error) {
      await handleSvnError(error, "copyPermalink");
    }
  }
}
