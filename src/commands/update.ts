import { l10n, window } from "vscode";
import { configuration } from "../helpers/configuration";
import { Repository } from "../repository";
import { handleSvnError } from "../svnErrorHandler";
import SvnError from "../svnError";
import { svnErrorCodes } from "../svn";
import { Command } from "./command";

export class Update extends Command {
  constructor() {
    super("svn.update", { repository: true });
  }

  public async execute(repository: Repository) {
    try {
      const ignoreExternals = configuration.get<boolean>(
        "update.ignoreExternals",
        false
      );
      const showUpdateMessage = configuration.get<boolean>(
        "showUpdateMessage",
        true
      );

      // 更新可能拉取几百 MB，进度条上的取消按钮真的会杀掉 svn 进程。
      const result = await repository.updateRevision(ignoreExternals, true);

      if (showUpdateMessage) {
        window.showInformationMessage(result);
      }
    } catch (error) {
      // 用户点击取消不是失败：不弹错误、不提示重试。
      if (
        error instanceof SvnError &&
        error.svnErrorCode === svnErrorCodes.Cancelled
      ) {
        window.showInformationMessage(l10n.t("Update cancelled."));
        return;
      }
      await handleSvnError(error, "update", repository.root);
    }
  }
}
