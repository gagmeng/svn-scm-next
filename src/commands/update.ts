import * as path from "path";
import { l10n, Uri, window } from "vscode";
import { configuration } from "../helpers/configuration";
import {
  collapseCoveredTargets,
  extractExplorerUris,
  isDirectoryOnDisk,
  resolveVersionedTargets
} from "../helpers/explorerTargets";
import { Repository } from "../repository";
import { handleSvnError } from "../svnErrorHandler";
import { isCancellationError } from "../cancellation";
import { normalizePath } from "../util";
import { Command } from "./command";

export class Update extends Command {
  constructor(commandName = "svn.update") {
    super(commandName, { repository: true });
  }

  public async execute(repository: Repository, ...args: unknown[]) {
    // 资源管理器传入选中的 URI；状态栏和命令面板不传 URI，更新整个工作副本。
    const explorerUris = extractExplorerUris(args);
    if (explorerUris) {
      await this.runByRepository(explorerUris, async (repo, resources) => {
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
        await updatePaths(repo, versioned);
      });
      return;
    }
    await updatePaths(repository);
  }
}

/** 只有省略目标参数才表示整仓更新，显式空选择不执行任何操作。 */
export async function updatePaths(
  repository: Repository,
  resources?: readonly Uri[],
  depth?: "empty"
): Promise<boolean> {
  let paths: string[] | undefined;
  if (depth === "empty") {
    // 传入变更每行只代表一个路径。目录和显式选中的子项都必须保留。
    if (!resources?.length) return false;
    paths = [
      ...new Map(
        resources.map(uri => [normalizePath(uri.fsPath), uri.fsPath])
      ).values()
    ];
  } else if (resources) {
    const targets = await Promise.all(
      resources.map(async uri => ({
        path: uri.fsPath,
        isDirectory: await isDirectoryOnDisk(uri)
      }))
    );
    paths = collapseCoveredTargets(targets);
    if (!paths.length) return false;
  }
  try {
    const ignoreExternals = configuration.get<boolean>(
      "update.ignoreExternals",
      true
    );
    const result = await repository.updateRevision(
      ignoreExternals,
      true,
      paths,
      depth
    );
    if (configuration.get<boolean>("showUpdateMessage", true)) {
      window.showInformationMessage(result);
    }
    return true;
  } catch (error) {
    if (isCancellationError(error)) {
      window.showInformationMessage(l10n.t("Update cancelled."));
    } else {
      await handleSvnError(error, "update", repository.root);
    }
    return false;
  }
}
