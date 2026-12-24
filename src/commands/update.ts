import * as path from "path";
import { l10n, window } from "vscode";
import { configuration } from "../helpers/configuration";
import {
  collapseCoveredTargets,
  extractExplorerUris,
  isDirectoryOnDisk,
  resolveVersionedTargets
} from "../helpers/explorerTargets";
import { Repository } from "../repository";
import { handleSvnError } from "../svnErrorHandler";
import SvnError from "../svnError";
import { svnErrorCodes } from "../svn";
import { Command } from "./command";

export class Update extends Command {
  constructor(commandName = "svn.update") {
    super(commandName, { repository: true });
  }

  public async execute(repository: Repository, ...args: unknown[]) {
    const ignoreExternals = configuration.get<boolean>(
      "update.ignoreExternals",
      true
    );
    const showUpdateMessage = configuration.get<boolean>(
      "showUpdateMessage",
      true
    );

    // Explorer passes the clicked Uri plus the selected Uris. Update only
    // those paths (files or folders); the status bar and command palette
    // pass no Uri and keep updating the whole working copy.
    const explorerUris = extractExplorerUris(args);
    if (explorerUris) {
      await this.runByRepository(explorerUris, async (repo, resources) => {
        // Unversioned/ignored paths make `svn update` fail (E155007/E155010),
        // so split them out: tell the user about the unversioned ones, skip
        // ignored ones silently, and update only versioned targets.
        const { versioned, unversioned } = await resolveVersionedTargets(
          repo,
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
        // A folder together with one of its files would otherwise make
        // `svn update` walk and report the child path twice.
        const targets = await Promise.all(
          versioned.map(async uri => ({
            path: uri.fsPath,
            isDirectory: await isDirectoryOnDisk(uri)
          }))
        );
        const paths = collapseCoveredTargets(targets);
        if (paths.length === 0) {
          return;
        }
        await this.updatePaths(repo, paths, ignoreExternals, showUpdateMessage);
      });
      return;
    }

    await this.updatePaths(
      repository,
      undefined,
      ignoreExternals,
      showUpdateMessage
    );
  }

  private async updatePaths(
    repository: Repository,
    paths: string[] | undefined,
    ignoreExternals: boolean,
    showUpdateMessage: boolean
  ): Promise<void> {
    try {
      // 更新可能拉取几百 MB，进度条上的取消按钮真的会杀掉 svn 进程。
      const result = await repository.updateRevision(
        ignoreExternals,
        true,
        paths
      );

      if (showUpdateMessage) {
        window.showInformationMessage(result);
      }
    } catch (error) {
      // 用户点击取消不是失败：不弹错误、不提示重试。
      if (
        error instanceof SvnError &&
        error.svnErrorCode === svnErrorCodes.Cancelled
      ) {
        window.showInformationMessage(l10n.t("Update cancelled."));
        return;
      }
      await handleSvnError(error, "update", repository.root);
    }
  }
}
