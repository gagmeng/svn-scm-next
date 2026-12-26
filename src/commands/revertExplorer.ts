import { Uri } from "vscode";
import { RevertCommand } from "./revert";

export class RevertExplorer extends RevertCommand {
  constructor() {
    super("svn.revertExplorer");
  }

  public async execute(mainUri?: Uri, allUris?: Uri[]) {
    const selected = allUris ?? (mainUri ? [mainUri] : []);
    await this.revert(selected, "revertExplorer");
  }
}
