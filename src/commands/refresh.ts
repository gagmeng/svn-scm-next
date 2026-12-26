import { configuration } from "../helpers/configuration";
import { Repository } from "../repository";
import { Command } from "./command";
import { refreshRemoteChanges } from "./refreshRemoteChanges";

export class Refresh extends Command {
  constructor() {
    super("svn.refresh", { repository: true });
  }

  public async execute(repository: Repository) {
    await repository.status();
    if (configuration.get<boolean>("refresh.remoteChanges", false)) {
      await refreshRemoteChanges(repository);
    }
  }
}
