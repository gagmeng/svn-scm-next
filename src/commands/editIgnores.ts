import { l10n, window } from "vscode";
import { EditDirectoryProperty } from "./editDirectoryProperty";

export class EditIgnores extends EditDirectoryProperty {
  constructor() {
    super("svn.editIgnores", "svn:ignore");
  }

  protected async promptEntry() {
    const pattern = await window.showInputBox({
      prompt: l10n.t("Glob pattern to ignore (e.g. *.log)"),
      placeHolder: "*.log"
    });
    return pattern?.trim();
  }
}
