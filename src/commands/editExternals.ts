import { statSync } from "fs";
import path from "path";
import { Uri, window, l10n, QuickPickItem } from "vscode";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

const ADD_ITEM = "Add new external…";

/**
 * Edit the `svn:externals` property of a directory. Entries are shown as
 * `local-path  →  URL`; checking entries removes them, the "Add" entry
 * appends a new one, and the rewritten list is stored with one `propset`.
 */
export class EditExternals extends Command {
  constructor() {
    super("svn.editExternals");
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

      let entries: string[];
      try {
        const raw = await repository.propget("svn:externals", dir);
        entries = raw.split(/\r?\n/).filter(line => line.trim() !== "");
      } catch (error) {
        await handleSvnError(error, "propget", repository.root);
        return;
      }

      const items: QuickPickItem[] = [
        { label: ADD_ITEM },
        ...entries.map(line => {
          const space = line.indexOf(" ");
          return {
            label: space > 0 ? line.slice(0, space) : line,
            description:
              space > 0
                ? line.slice(space + 1).trim()
                : l10n.t("(checked entries will be removed)")
          };
        })
      ];

      const selected = await window.showQuickPick(items, {
        placeHolder: l10n.t("svn:externals on {0}", dir),
        canPickMany: true
      });
      if (!selected) {
        return;
      }

      const next = entries.filter(line => {
        const space = line.indexOf(" ");
        const key = space > 0 ? line.slice(0, space) : line;
        return !selected.some(item => item.label === key);
      });

      if (selected.some(item => item.label === ADD_ITEM)) {
        const localPath = await window.showInputBox({
          prompt: l10n.t("Local path for the external (relative to {0})", dir),
          placeHolder: "libs/shared"
        });
        if (localPath === undefined) {
          return;
        }
        const url = await window.showInputBox({
          prompt: l10n.t(
            "Repository URL of the external (optionally ^/…-relative, with optional -r or @peg revision)"
          ),
          placeHolder: "^/trunk/libs/shared"
        });
        if (url === undefined) {
          return;
        }
        if (localPath.trim() && url.trim()) {
          next.push(`${localPath.trim()} ${url.trim()}`);
        }
      }

      try {
        if (next.length === 0) {
          await repository.propdel("svn:externals", dir);
          window.showInformationMessage(
            l10n.t("svn:externals removed from {0}", dir)
          );
        } else {
          await repository.propset(
            "svn:externals",
            next.join("\n") + "\n",
            dir
          );
          window.showInformationMessage(
            l10n.t("svn:externals updated on {0}", dir)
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
