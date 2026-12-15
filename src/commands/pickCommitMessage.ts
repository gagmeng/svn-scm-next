import { l10n, window } from "vscode";
import { getCommitDescription, getCommitLabel } from "../historyView/common";
import { Repository } from "../repository";
import { Command } from "./command";
import { configuration } from "../helpers/configuration";
import * as semver from "semver";
import { ISvnLogEntry } from "../common/types";

export class PickCommitMessage extends Command {
  constructor(private svnVersion: string) {
    super("svn.pickCommitMessage", { repository: true });
  }

  public async execute(repository: Repository) {
    const is18orGreater = semver.satisfies(this.svnVersion, ">= 1.8");
    let logs: ISvnLogEntry[] = [];
    const user = configuration.get("previousCommitsUser", null);
    if (user && is18orGreater) {
      logs = await repository.logByUser(user);
    } else {
      logs = await repository.log("HEAD", "0", 20);
    }

    if (!logs.length) {
      return;
    }

    const picks = logs.map(entry => ({
      label: getCommitLabel(entry),
      description: getCommitDescription(entry),
      message: entry.msg
    }));
    const selected = await window.showQuickPick(picks, {
      placeHolder: l10n.t("Filter by revision, author or message"),
      matchOnDescription: true
    });

    if (selected === undefined) {
      return;
    }

    const msg = selected.message;

    repository.inputBox.value = msg;

    return msg;
  }
}
