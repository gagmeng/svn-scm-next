import { Uri } from "vscode";
import { Command } from "./command";
import { refreshRemoteChanges } from "./refreshRemoteChanges";
import { updatePaths } from "./update";

export class PullIncommingChange extends Command {
  constructor() {
    super("svn.treeview.pullIncomingChange");
  }

  public async execute(...changes: unknown[]) {
    // VS Code supplies (focused row, selection) for a multi-select tree.
    // The focused row is not an additional target. Also accept flat SCM args.
    const selection: unknown[] =
      changes.length === 2 && Array.isArray(changes[1]) ? changes[1] : changes;
    const uris: Uri[] = [];
    const owners = new Map<Uri, unknown>();
    const branches = new Map<Uri, unknown>();
    for (const change of selection.flat()) {
      if (!change || typeof change !== "object") continue;
      const uri =
        change instanceof Uri
          ? change
          : "resourceUri" in change
            ? change.resourceUri
            : "uri" in change
              ? change.uri
              : undefined;
      if (!(uri instanceof Uri && uri.scheme === "file" && uri.fsPath))
        continue;
      uris.push(uri);
      if ("repository" in change) owners.set(uri, change.repository);
      if ("branchUrl" in change) branches.set(uri, change.branchUrl);
    }
    if (!uris.length) return;

    await this.runByRepository(uris, async (repository, resources) => {
      // A stale tree row must not be redirected to an enclosing working copy
      // after its owner is closed. Remote additions need not exist on disk.
      const targets = resources.filter(
        uri =>
          (!owners.has(uri) || owners.get(uri) === repository) &&
          (!branches.has(uri) ||
            branches.get(uri) === repository.remoteSnapshotUrl)
      );
      if (!(await updatePaths(repository, targets, "empty"))) return;

      // An update schedules a check when polling is enabled. Otherwise refresh
      // just the copy whose selection was successfully updated.
      if (!repository.remotePollingEnabled)
        await refreshRemoteChanges(repository);
    });
  }
}
