import { l10n, window } from "vscode";
import { EditDirectoryProperty } from "./editDirectoryProperty";

export class EditExternals extends EditDirectoryProperty {
  constructor() {
    super("svn.editExternals", "svn:externals");
  }

  protected async promptEntry(dir: string) {
    const localPath = (
      await window.showInputBox({
        prompt: l10n.t("Local path for the external (relative to {0})", dir),
        placeHolder: "libs/shared"
      })
    )?.trim();
    if (!localPath) return;
    const url = (
      await window.showInputBox({
        prompt: l10n.t(
          "Repository URL of the external (optionally ^/…-relative, with optional -r or @peg revision)"
        ),
        placeHolder: "^/trunk/libs/shared"
      })
    )?.trim();
    if (!url) return;
    // 相对 URL 需要新语法：[-r REV] URL[@PEG] LOCALPATH。
    const target =
      /\s/.test(localPath) && !/^(["']).*\1$/.test(localPath)
        ? `"${localPath}"`
        : localPath;
    return `${url} ${target}`;
  }
}
