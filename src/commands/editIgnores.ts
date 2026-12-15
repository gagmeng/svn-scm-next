import { statSync } from "fs";
import path from "path";
import { Uri, window, l10n, QuickPickItem } from "vscode";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

const ADD_ITEM = "Add new pattern…";

/**
 * Edit the `svn:ignore` property of a directory: multi-pick existing patterns
 * to delete them, or pick the "Add" entry to append a new one, then the whole
 * list is written back with one `propset` (or `propdel` when empty).
 */
export class EditIgnores extends Command {
  constructor() {
    super("svn.editIgnores");
  }

  public async execute(resourceUri?: Uri) {
    const dir = this.resolveDirectory(resourceUri);
    if (!dir) {
      window.showErrorMessage(l10n.t("No file or folder is currently open"));
      return;
    }

    await this.runByRepository(Uri.file(dir), async repository => {
      if (!repository) {
        return;
      }

      let current: string[];
      try {
        const raw = await repository.propget("svn:ignore", dir);
        current = raw.split(/\r?\n/).filter(line => line.trim() !== "");
      } catch (error) {
        await handleSvnError(error, "propget", repository.root);
        return;
      }

      const items: QuickPickItem[] = [
        { label: ADD_ITEM },
        ...current.map(pattern => ({
          label: pattern,
          description: l10n.t("(checked patterns will be removed)")
        }))
      ];

      const selected = await window.showQuickPick(items, {
        placeHolder: l10n.t("svn:ignore on {0}", dir),
        canPickMany: true
      });
      if (!selected) {
        return;
      }

      const next = [...current];
      let wantAdd = false;
      for (const item of selected) {
        if (item.label === ADD_ITEM) {
          wantAdd = true;
        } else {
          const idx = next.indexOf(item.label);
          if (idx >= 0) {
            next.splice(idx, 1);
          }
        }
      }

      if (wantAdd) {
        const pattern = await window.showInputBox({
          prompt: l10n.t("Glob pattern to ignore (e.g. *.log)"),
          placeHolder: "*.log"
        });
        if (pattern === undefined) {
          return;
        }
        if (pattern.trim() && !next.includes(pattern.trim())) {
          next.push(pattern.trim());
        }
      }

      try {
        if (next.length === 0) {
          await repository.propdel("svn:ignore", dir);
          window.showInformationMessage(
            l10n.t("svn:ignore removed from {0}", dir)
          );
        } else {
          await repository.propset("svn:ignore", next.join("\n") + "\n", dir);
          window.showInformationMessage(
            l10n.t("svn:ignore updated on {0}", dir)
          );
        }
      } catch (error) {
        await handleSvnError(error, "propset", repository.root);
      }
    });
  }

  private resolveDirectory(resourceUri?: Uri): string | undefined {
    let uri: Uri | undefined = resourceUri;
    if (!uri) {
      uri = this.getUriFromActiveTab();
    }
    if (!uri) {
      uri = window.activeTextEditor?.document.uri;
    }
    if (!uri || uri.scheme !== "file") {
      return undefined;
    }
    const fsPath = uri.fsPath;
    // A directory keeps itself as the target; a file contributes its parent.
    try {
      if (statSync(fsPath).isDirectory()) {
        return fsPath;
      }
    } catch {
      // Missing/unreadable path — svn itself will report a precise error.
    }
    return path.dirname(fsPath);
  }
}
