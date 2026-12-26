import { SourceControlResourceState, Uri } from "vscode";
import { confirmRevert } from "../input/revert";
import { handleSvnError } from "../svnErrorHandler";
import { normalizePath } from "../util";
import { Command } from "./command";

export abstract class RevertCommand extends Command {
  protected async revert(
    uris: Uri[],
    operation: "revert" | "revertAll" | "revertExplorer"
  ) {
    const targets = new Map<string, Uri>();
    for (const uri of uris) {
      if (uri.scheme === "file") targets.set(normalizePath(uri.fsPath), uri);
    }
    if (!targets.size) return;

    // 先固定各工作副本的实际参数；所有分组共用一次确认，不能边询问边执行。
    const groups = await this.runByRepository(
      [...targets.values()],
      async (repository, resources) => {
        const paths = resources.map(resource => resource.fsPath);
        if (operation !== "revertExplorer") paths.reverse();
        return { repository, paths };
      }
    );
    const depth = await confirmRevert(groups);
    if (!depth) return;

    await Promise.all(
      groups.map(async ({ repository, paths }) => {
        try {
          await repository.revert(paths, depth);
        } catch (error) {
          await handleSvnError(error, operation, repository.root);
        }
      })
    );
  }
}

export class Revert extends RevertCommand {
  constructor() {
    super("svn.revert");
  }

  public async execute(...resourceStates: SourceControlResourceState[]) {
    const selection = await this.getResourceStates(resourceStates);
    await this.revert(
      selection.map(resource => resource.resourceUri),
      "revert"
    );
  }
}
