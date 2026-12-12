import { Uri, window } from "vscode";
import { configuration } from "../helpers/configuration";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

interface IIncomingChangeItem {
  uri: Uri;
  repository: { pullIncomingChange(path: string): Promise<string> };
}

export class PullIncommingChange extends Command {
  constructor() {
    super("svn.treeview.pullIncomingChange");
  }

  public async execute(...changes: any[]) {
    const showUpdateMessage = configuration.get<boolean>(
      "showUpdateMessage",
      true
    );

    // Handle IncomingChangeItem from the new IncomingChangesProvider view
    if (changes[0] && changes[0].uri && changes[0].repository) {
      const item = changes[0] as IIncomingChangeItem;
      try {
        const result = await item.repository.pullIncomingChange(
          item.uri.fsPath
        );

        if (showUpdateMessage) {
          window.showInformationMessage(result);
        }
      } catch (error) {
        await handleSvnError(error, "pullIncomingChange");
      }

      return;
    }

    // Handle SCM resource states
    const uris = changes.map(change => change.resourceUri);

    await this.runByRepository(uris, async (repository, resources) => {
      if (!repository) {
        return;
      }

      const files = resources.map(resource => resource.fsPath);

      // `forEach` with an async callback would drop every rejection on the
      // floor; a sequential loop lets one failure be reported and still lets
      // the remaining files be pulled.
      for (const path of files) {
        try {
          const result = await repository.pullIncomingChange(path);

          if (showUpdateMessage) {
            window.showInformationMessage(result);
          }
        } catch (error) {
          await handleSvnError(error, "pullIncomingChange");
        }
      }
    });
  }
}
