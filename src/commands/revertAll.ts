import { SourceControlResourceGroup } from "vscode";
import { RevertCommand } from "./revert";

export class RevertAll extends RevertCommand {
  constructor() {
    super("svn.revertAll");
  }

  public async execute(resourceGroup: SourceControlResourceGroup) {
    await this.revert(
      resourceGroup.resourceStates.map(resource => resource.resourceUri),
      "revertAll"
    );
  }
}
