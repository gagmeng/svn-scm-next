import { l10n, window } from "vscode";
import { Repository } from "../repository";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

export class ApplyPatch extends Command {
  constructor() {
    super("svn.applyPatch", { repository: true });
  }

  public async execute(repository: Repository) {
    const uris = await window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      openLabel: l10n.t("Apply Patch"),
      filters: {
        [l10n.t("Patch files")]: ["patch", "diff"],
        [l10n.t("All files")]: ["*"]
      }
    });

    if (!uris || uris.length === 0) {
      return;
    }

    const patchFile = uris[0].fsPath;

    try {
      const output = await repository.applyPatch(patchFile);
      // `svn patch` prints one line per affected path ("U foo.ts", …).
      const affected = output
        .split(/\r?\n/)
        .filter(line => line.trim().length > 0).length;
      window.showInformationMessage(
        l10n.t("Patch applied: {0} file(s) affected", affected)
      );
    } catch (error) {
      await handleSvnError(error, "applyPatch", repository.root);
    }
  }
}
