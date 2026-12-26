import { l10n, MessageItem, window } from "vscode";
import { getCommitDescription, getCommitLabel } from "../historyView/common";
import { Repository } from "../repository";
import { Command } from "./command";
import { configuration } from "../helpers/configuration";
import * as semver from "semver";

export class PickCommitMessage extends Command {
  constructor(private svnVersion: string) {
    super("svn.pickCommitMessage", { repository: true });
  }

  public async execute(
    repository: Repository,
    _hint?: unknown,
    mode?: "selectOnly"
  ) {
    const message = await this.select(repository);
    // The webview owns a separate draft. Even if it was closed while the
    // picker was open, selecting history must never write through to SCM.
    if (message === undefined || mode === "selectOnly") return message;

    const box = repository.inputBox;
    const draft = box.value;
    if (draft === message) return message;
    if (draft) {
      const replace = { title: l10n.t("Replace my draft") };
      const choice = await window.showWarningMessage<MessageItem>(
        l10n.t("Replace your draft with this commit message?"),
        { modal: true, detail: message },
        replace,
        { title: l10n.t("Keep my draft"), isCloseAffordance: true }
      );
      if (choice !== replace || box.value !== draft) return undefined;
    }
    box.value = message;
    if (draft) {
      const restore = l10n.t("Restore draft");
      void window
        .showInformationMessage(l10n.t("Draft replaced."), restore)
        .then(choice => {
          if (choice === restore && box.value === message) box.value = draft;
        });
    }
    return message;
  }

  private async select(repository: Repository) {
    const user = configuration.get("previousCommitsUser", null);
    const logs =
      user && semver.satisfies(this.svnVersion, ">= 1.8")
        ? await repository.logByUser(user)
        : await repository.log("HEAD", "0", 20);
    if (!logs.length) return undefined;
    const picks = logs.map(entry => ({
      label: getCommitLabel(entry),
      description: getCommitDescription(entry),
      message: entry.msg
    }));
    const selected = await window.showQuickPick(picks, {
      placeHolder: l10n.t("Filter by revision, author or message"),
      matchOnDescription: true
    });
    return selected?.message;
  }
}
