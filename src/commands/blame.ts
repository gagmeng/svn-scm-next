import { Uri, window } from "vscode";
import { Command } from "./command";
import { BlameProvider } from "../blameProvider";

export class Blame extends Command {
  private _blameProvider: BlameProvider;

  constructor(blameProvider: BlameProvider) {
    super("svn.blame");

    this._blameProvider = blameProvider;
  }

  public async execute(...args: any[]): Promise<void> {
    if (args.length > 0 && args[0] instanceof Uri) {
      // Optional second argument: blame range (e.g. "1:123"), used by the
      // log table's "blame at this revision" row action.
      const revision = typeof args[1] === "string" ? args[1] : undefined;
      await this._blameProvider.showBlame(args[0], revision);
    } else {
      const editor = window.activeTextEditor;
      if (!editor) {
        return;
      }

      await this._blameProvider.showBlame(editor.document.uri);
    }
  }
}
