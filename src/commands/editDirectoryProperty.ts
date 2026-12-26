import * as path from "path";
import { l10n, QuickPickItem, Uri, window } from "vscode";
import { isDirectoryOnDisk } from "../helpers/explorerTargets";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

interface PropertyItem extends QuickPickItem {
  /** 原始行号或新增行的唯一编号。显示文本可能重复。 */
  line: number;
}

interface PropertyAction extends QuickPickItem {
  action: "add" | "remove" | "save";
}

export abstract class EditDirectoryProperty extends Command {
  constructor(
    command: string,
    private readonly property: "svn:externals" | "svn:ignore"
  ) {
    super(command);
  }

  protected abstract promptEntry(dir: string): Promise<string | undefined>;

  private async editLines(dir: string, lines: string[]) {
    const external = this.property === "svn:externals";
    const title = external
      ? l10n.t("svn:externals on {0}", dir)
      : l10n.t("svn:ignore on {0}", dir);
    const add: PropertyAction = {
      action: "add",
      label: external ? l10n.t("Add new external…") : l10n.t("Add new pattern…")
    };
    // 空行和外链注释随草稿原位保留，不参与移除或计数。
    const isEntry = ({ label }: PropertyItem) =>
      label.trim() && !(external && label.trimStart().startsWith("#"));
    let draft: PropertyItem[] = lines.map((label, line) => ({ label, line }));
    let nextLine = lines.length;
    const originalCount = draft.filter(isEntry).length;
    let first = true;

    for (;;) {
      const entries = draft.filter(isEntry);
      const kept = entries.filter(item => item.line < lines.length).length;
      const actions: PropertyAction[] = [add];
      if (entries.length) {
        actions.push({ action: "remove", label: l10n.t("Remove entries…") });
      }
      if (!first) {
        if (
          draft.length === lines.length &&
          draft.every((item, i) => item.label === lines[i])
        )
          return;
        actions.unshift({
          action: "save",
          label: l10n.t("Save"),
          detail: l10n.t(
            "Add: {0} · Remove: {1} · Keep: {2}",
            entries.length - kept,
            originalCount - kept,
            kept
          )
        });
      }
      const choice =
        first && !entries.length
          ? add
          : await window.showQuickPick(actions, { title });
      first = false;
      if (!choice) return;
      if (choice.action === "save") return draft.map(item => item.label);
      if (choice.action === "add") {
        const entry = await this.promptEntry(dir);
        if (!entry) return;
        if (!draft.some(item => item.label === entry)) {
          draft.push({
            label: entry,
            line: nextLine++,
            description: l10n.t("Added")
          });
        }
        continue;
      }

      const selected = await window.showQuickPick(entries, {
        title,
        placeHolder: l10n.t("Select entries to remove"),
        canPickMany: true
      });
      if (!selected) return;
      const removed = new Set(selected.map(item => item.line));
      draft = draft.filter(item => !removed.has(item.line));
    }
  }

  public async execute(resourceUri?: Uri) {
    const uri =
      resourceUri ??
      this.getUriFromActiveTab() ??
      window.activeTextEditor?.document.uri;
    if (uri?.scheme !== "file") {
      window.showErrorMessage(l10n.t("No file or folder is currently open"));
      return;
    }
    // 已删除的文件仍可编辑其父目录的属性。
    const dir = (await isDirectoryOnDisk(uri))
      ? uri.fsPath
      : path.dirname(uri.fsPath);

    await this.runByRepository(Uri.file(dir), async repository => {
      let raw: string | undefined;
      try {
        raw = await repository.propgetOptional(this.property, dir);
      } catch (error) {
        await handleSvnError(error, "propget", repository.root);
        return;
      }

      const external = this.property === "svn:externals";
      const lines = raw ? raw.split(/\r?\n/) : [];
      if (lines.at(-1) === "") lines.pop();
      const next = await this.editLines(dir, lines);
      if (!next) return;

      try {
        // 草稿基于整个属性；保存期间不能覆盖外部工具或另一编辑窗口写入的新条目。
        if ((await repository.propgetOptional(this.property, dir)) !== raw) {
          window.showWarningMessage(
            l10n.t(
              "{0} on {1} changed while you were editing. Nothing was saved. Reopen the editor to review the changes.",
              this.property,
              dir
            )
          );
          return;
        }
      } catch (error) {
        await handleSvnError(error, "propget", repository.root);
        return;
      }

      try {
        if (!next.some(line => line.trim())) {
          await repository.propdel(this.property, dir);
          window.showInformationMessage(
            external
              ? l10n.t("svn:externals removed from {0}", dir)
              : l10n.t("svn:ignore removed from {0}", dir)
          );
        } else {
          await repository.propset(this.property, next.join("\n") + "\n", dir);
          window.showInformationMessage(
            external
              ? l10n.t("svn:externals updated on {0}", dir)
              : l10n.t("svn:ignore updated on {0}", dir)
          );
        }
      } catch (error) {
        await handleSvnError(error, "propset", repository.root);
      }
    });
  }
}
