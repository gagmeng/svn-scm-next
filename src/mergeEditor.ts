import { commands, Uri } from "vscode";
import { ISvnTextConflictInputs } from "./common/types";

const openMergeEditorCommand = "_open.mergeEditor";

interface CommandApi {
  getCommands(filterInternal?: boolean): Thenable<string[]>;
  executeCommand(command: string, ...args: unknown[]): Thenable<unknown>;
}

/**
 * Hand an SVN text conflict to the VS Code merge editor.
 *
 * The merge editor is an internal VS Code API and is not part of the public
 * extension API, so the command is probed before use and the caller falls back
 * to opening the conflicted file when it is unavailable.
 */
export async function openMergeEditor(
  inputs: ISvnTextConflictInputs,
  output: Uri,
  commandApi: CommandApi = commands
): Promise<boolean> {
  const available = await commandApi.getCommands();
  if (!available.includes(openMergeEditorCommand)) {
    return false;
  }

  try {
    await commandApi.executeCommand(openMergeEditorCommand, {
      base: Uri.file(inputs.base),
      input1: { uri: Uri.file(inputs.incoming), title: "Incoming" },
      input2: { uri: Uri.file(inputs.current), title: "Current" },
      output
    });
    return true;
  } catch (error) {
    console.warn("Unable to open VS Code merge editor", error);
    return false;
  }
}
