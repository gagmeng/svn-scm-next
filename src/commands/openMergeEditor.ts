import { commands, SourceControlResourceState } from "vscode";
import { Status } from "../common/types";
import { hasCompleteConflictMarkers } from "../conflictMarkers";
import { readFile } from "../fs";
import { openMergeEditor } from "../mergeEditor";
import { Command } from "./command";

export class OpenMergeEditor extends Command {
  constructor() {
    super("svn.openMergeEditor");
  }

  public async execute(resourceState?: SourceControlResourceState) {
    const selection = await this.getResourceStates(
      resourceState ? [resourceState] : []
    );
    const resource = selection[0];

    if (!resource) {
      return;
    }

    const target = resource.resourceUri;
    let opened = false;

    if (resource.type === Status.CONFLICTED) {
      try {
        await this.runByRepository([target], async repository => {
          if (!repository) {
            return;
          }

          const inputs = await repository.getTextConflictInputs(
            target.fsPath
          );
          if (!inputs) {
            return;
          }

          const text = await readFile(target.fsPath);
          if (!hasCompleteConflictMarkers(text.toString())) {
            return;
          }

          opened = await openMergeEditor(inputs, target);
        });
      } catch (error) {
        console.warn("Unable to load SVN conflict inputs", error);
      }
    }

    if (!opened) {
      await commands.executeCommand("vscode.open", target);
    }
  }
}
