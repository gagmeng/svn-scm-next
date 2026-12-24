import { BlameProvider } from "../blameProvider";
import { Command } from "./command";

export class BlameOpenRevisionDiff extends Command {
  private _blameProvider: BlameProvider;

  constructor(blameProvider: BlameProvider) {
    super("svn.blame.openRevisionDiff");

    this._blameProvider = blameProvider;
  }

  public async execute(args?: {
    revision?: string;
    file?: string;
  }): Promise<void> {
    await this._blameProvider.openRevisionDiff(args);
  }
}
