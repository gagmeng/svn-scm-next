import * as path from "path";
import {
  l10n,
  SourceControlResourceState,
  Uri,
  window,
  workspace
} from "vscode";
import {
  collapseCoveredTargets,
  extractExplorerUris,
  isDirectoryOnDisk,
  resolveVersionedTargets
} from "../helpers/explorerTargets";
import { Repository } from "../repository";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

/** Default file name offered in the save dialog. */
export function defaultPatchFileName(files: string[]): string {
  if (files.length === 1) {
    return `${path.basename(files[0])}.patch`;
  }
  return "changes.patch";
}

/**
 * Default location of the save dialog: the working-copy root, so the patch
 * does not land in the middle of a deep source tree.
 */
export function defaultPatchUri(workspaceRoot: string, files: string[]): Uri {
  return Uri.file(path.join(workspaceRoot, defaultPatchFileName(files)));
}

/**
 * True when `svn diff` produced nothing but whitespace (no text or property
 * changes, or a target with nothing to compare).
 */
export function isPatchEmpty(content: Uint8Array): boolean {
  for (const byte of content) {
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      return false;
    }
  }
  return true;
}

/**
 * Save the `svn diff` of the selected changed files as a patch file
 * (TortoiseSVN's "Create patch…").
 *
 * Uses the raw diff bytes rather than the decoded string: a patch for a GBK
 * file has to keep its GBK context lines to apply cleanly on another working
 * copy, and re-encoding them as UTF-8 made `svn patch` reject the hunk.
 */
export class CreatePatch extends Command {
  constructor(commandName = "svn.createPatch") {
    super(commandName);
  }

  public async execute(...args: any[]) {
    const explorerUris = extractExplorerUris(args);
    if (explorerUris) {
      await this.createExplorerPatch(explorerUris);
      return;
    }

    const selection = await this.getResourceStates(
      args as SourceControlResourceState[]
    );

    if (selection.length === 0) {
      return;
    }

    const uris = selection.map(resource => resource.resourceUri);

    await this.runByRepository(uris, async (repository, resources) => {
      if (!repository) {
        return;
      }

      const files = resources.map(resource => resource.fsPath);
      await this.savePatch(repository, files);
    });
  }

  /**
   * Explorer menu entry: files and folders are both accepted. `svn diff` is
   * recursive for folders; unversioned targets must be filtered out because
   * `svn diff` rejects them with E155010.
   */
  private async createExplorerPatch(uris: Uri[]): Promise<void> {
    await this.runByRepository(uris, async (repository, resources) => {
      if (!repository) {
        return;
      }

      const { versioned, unversioned } = await resolveVersionedTargets(
        repository,
        resources
      );

      if (unversioned.length > 0) {
        window.showWarningMessage(
          l10n.t(
            "{0} is not under version control",
            unversioned.map(uri => path.basename(uri.fsPath)).join(", ")
          )
        );
      }

      if (versioned.length === 0) {
        return;
      }

      // Drop duplicates and files already covered by a selected folder so
      // `svn diff` does not emit the same file hunk twice.
      const targets = await Promise.all(
        versioned.map(async uri => ({
          path: uri.fsPath,
          isDirectory: await isDirectoryOnDisk(uri)
        }))
      );
      await this.savePatch(repository, collapseCoveredTargets(targets));
    });
  }

  private async savePatch(
    repository: Repository,
    files: string[]
  ): Promise<void> {
    let content: Buffer;
    try {
      content = await repository.patchBuffer(files);
    } catch (error) {
      await handleSvnError(error, "createPatch", repository.root);
      return;
    }

    if (isPatchEmpty(content)) {
      window.showInformationMessage(
        l10n.t("No changes to create a patch from.")
      );
      return;
    }

    const uri = await window.showSaveDialog({
      defaultUri: defaultPatchUri(repository.workspaceRoot, files),
      filters: {
        [l10n.t("Patch files")]: ["patch", "diff"],
        [l10n.t("All files")]: ["*"]
      },
      saveLabel: l10n.t("Save"),
      title: l10n.t("Create Patch")
    });

    if (!uri) {
      return;
    }

    try {
      await workspace.fs.writeFile(uri, content);
      window.showInformationMessage(l10n.t("Patch saved to {0}", uri.fsPath));
    } catch (error) {
      await handleSvnError(error, "createPatch", repository.root);
    }
  }
}
