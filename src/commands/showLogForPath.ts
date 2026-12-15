import { commands, Uri, window, l10n } from "vscode";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

/**
 * "Show log for this file or folder" — the TortoiseSVN entry point the log
 * view was missing.
 *
 * The real work is done by the log provider: a path is just another log
 * source, and `svn log <url-of-path>` is already filtered to revisions that
 * touched it. This command only resolves the path from whatever the menu
 * handed us and delegates.
 */
export class ShowLogForPath extends Command {
  constructor() {
    super("svn.showLogForPath", { repository: true });
  }

  public async execute(_repository: unknown, arg?: unknown) {
    const uri = this.toUri(arg) ?? this.getUriFromActiveTab();

    if (!uri) {
      window.showWarningMessage(l10n.t("Select a file or folder first"));
      return;
    }

    if (uri.scheme !== "file") {
      window.showWarningMessage(
        l10n.t("Only files in the working copy can be logged this way")
      );
      return;
    }

    try {
      await commands.executeCommand("svn.repolog.showPathLog", uri.fsPath);
    } catch (error) {
      await handleSvnError(error, "showLogForPath");
    }
  }

  private toUri(arg?: unknown): Uri | undefined {
    if (arg instanceof Uri) {
      return arg;
    }

    const resourceUri = (arg as { resourceUri?: unknown } | undefined)
      ?.resourceUri;

    return resourceUri instanceof Uri ? resourceUri : undefined;
  }
}
