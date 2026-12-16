import { Repository } from "../repository";
import { Command } from "./command";

export class RefreshRemoteChanges extends Command {
  constructor() {
    super("svn.refreshRemoteChanges", { repository: true });
  }

  public async execute(repository: Repository) {
    // `updateRemoteChangedFiles` is debounced and honours the polling
    // frequency (a frequency of 0 makes it a no-op) — neither is acceptable
    // for an explicit user command. Scan now, and await it.
    await repository.refreshRemoteChangesNow();
  }
}
