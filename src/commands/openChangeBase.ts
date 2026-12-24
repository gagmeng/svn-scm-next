import * as path from "path";
import { l10n, SourceControlResourceState, Uri, window } from "vscode";
import { Status } from "../common/types";
import { stat } from "../fs";
import {
  buildMissingBasePatch,
  collectMissingPaths,
  combinePatchTexts
} from "../helpers/missingDiff";
import {
  collapseCoveredTargets,
  extractExplorerUris,
  IExplorerPathTarget,
  resolveVersionedTargets,
  resourceFromStatus
} from "../helpers/explorerTargets";
import { Resource } from "../resource";
import { handleSvnError } from "../svnErrorHandler";
import { normalizePath } from "../util";
import { Command } from "./command";

export class OpenChangeBase extends Command {
  constructor(commandName = "svn.openChangeBase") {
    super(commandName, {});
  }

  public async execute(arg?: Resource | Uri, ...rest: any[]) {
    const explorerUris = extractExplorerUris([arg, ...rest]);
    if (explorerUris) {
      return this.openExplorerDiffBase(explorerUris);
    }

    return this.openChange(arg, "BASE", rest as SourceControlResourceState[]);
  }

  /**
   * "Diff with BASE" from the Explorer: a changed file opens the usual
   * side-by-side diff. Folders, added/deleted files and multi-selections have
   * no single file diff to open, so they show their combined `svn diff` in a
   * patch preview (which also handles recursive folder diffs).
   */
  private async openExplorerDiffBase(uris: Uri[]): Promise<void> {
    await this.runByRepository(uris, async (repository, resources) => {
      const { versioned, unversioned, statusByPath } =
        await resolveVersionedTargets(repository, resources);
      const directResources: Resource[] = [];
      const patchPaths: string[] = [];
      const allTargets: IExplorerPathTarget[] = [];

      for (const uri of versioned) {
        const status = statusByPath?.get(normalizePath(uri.fsPath));
        const resource = status
          ? resourceFromStatus(repository, status)
          : repository.getResourceFromFile(uri);

        // Missing entries are handled separately: `svn diff` silently omits
        // them (even inside a selected folder), so they need a BASE-vs-empty
        // deletion patch. Do not also open them as a one-sided BASE document
        // or route them through the native diff.
        if (
          status?.status === Status.MISSING ||
          resource?.type === Status.MISSING
        ) {
          continue;
        }

        let isDirectory = false;
        try {
          isDirectory = (await stat(uri.fsPath)).isDirectory();
        } catch {
          isDirectory = false;
        }
        allTargets.push({ path: uri.fsPath, isDirectory });

        if (
          !isDirectory &&
          resource &&
          (resource.type === Status.MODIFIED ||
            resource.type === Status.CONFLICTED ||
            (resource.type === Status.ADDED && resource.renameResourceUri))
        ) {
          directResources.push(resource);
        } else {
          // Replaced files have no BASE content readable through `svn cat`
          // (`E200009: no pristine version`), but `svn diff` compares the
          // replaced file against its committed predecessor, so they use the
          // patch path like added/deleted files and folders.
          patchPaths.push(uri.fsPath);
        }
      }

      // A selected folder can contain missing children alongside modified
      // ones; `statusByPath` holds the recursive status entries needed to
      // find them.
      const missingPaths = collectMissingPaths(
        repository,
        versioned.map(uri => uri.fsPath),
        statusByPath
      );

      if (unversioned.length > 0) {
        window.showWarningMessage(
          l10n.t(
            "{0} is not under version control",
            unversioned.map(uri => path.basename(uri.fsPath)).join(", ")
          )
        );
      }

      if (
        patchPaths.length === 0 &&
        directResources.length === 0 &&
        missingPaths.length === 0
      ) {
        return;
      }

      if (missingPaths.length === 0 && patchPaths.length === 0) {
        if (directResources.length === 1) {
          await this._openResource(
            directResources[0],
            "BASE",
            undefined,
            false,
            true
          );
        } else {
          for (const resource of directResources) {
            await this._openResource(resource, "BASE", false, false, true);
          }
        }
        return;
      }

      // A mixed selection (files + folders, added/deleted items, or missing
      // entries) is shown as one combined patch so no target is silently
      // dropped. Collapse duplicates and children of selected folders first:
      // `svn diff` would otherwise repeat the child's patch.
      try {
        const parts: string[] = [];
        if (patchPaths.length > 0) {
          parts.push(
            await repository.patch(collapseCoveredTargets(allTargets))
          );
        }
        if (missingPaths.length > 0) {
          parts.push(await buildMissingBasePatch(repository, missingPaths));
        }
        const content = combinePatchTexts(parts);
        if (!content.trim()) {
          window.showInformationMessage(
            l10n.t("No changes to compare with BASE.")
          );
          return;
        }
        await this.showDiffPath(repository, content);
      } catch (error) {
        await handleSvnError(error, "openChangeBase", repository.root);
      }
    });
  }
}
