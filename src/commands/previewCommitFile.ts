import * as path from "path";
import { commands, Uri, window, l10n } from "vscode";
import { Command } from "./command";
import { tempSvnFs } from "../temp_svn_fs";
import { SourceControlManager } from "../source_control_manager";
import { handleSvnError } from "../svnErrorHandler";

/**
 * Show one file's pending changes as a patch, from the commit dialog.
 *
 * The dialog lists the paths about to be committed; before this, the only way
 * to see *what* had changed in one of them was to cancel the commit, open the
 * file and diff it by hand. `svn diff` is what the commit itself sends, so a
 * preview cannot disagree with reality — unlike a `vscode.diff` between the
 * file and its BASE, which misses property and scheduling changes (an added
 * file shows an empty BASE, a deleted one has no text at all).
 */
export class PreviewCommitFile extends Command {
  constructor() {
    super("svn.previewCommitFile");
  }

  public async execute(file?: string) {
    // The webview passes the file's absolute path; invoked from the palette
    // there is no argument and nothing to preview.
    if (!file) {
      return;
    }

    const sourceControlManager = (await commands.executeCommand(
      "svn.getSourceControlManager",
      ""
    )) as SourceControlManager;
    const uri = Uri.file(file);
    const repository = sourceControlManager.getRepository(uri);
    if (!repository) {
      window.showWarningMessage(
        l10n.t("{0} is not under version control", file)
      );
      return;
    }

    try {
      const content = await repository.patch([file]);
      if (!content.trim()) {
        // Listed for commit because of a property or scheduling change while
        // the text itself is identical.
        window.showInformationMessage(l10n.t("No text changes in {0}.", file));
        return;
      }

      const target = tempSvnFs.createTempDocument(
        "commit-preview",
        `${path.basename(file)}.diff`,
        content
      );
      await window.showTextDocument(target, { preview: true });
    } catch (error) {
      await handleSvnError(error, "previewCommitFile");
    }
  }
}
