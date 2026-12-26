import { l10n, window } from "vscode";

/** 只有明确选择操作按钮才执行；Esc、关闭和取消都不执行。 */
export async function confirmAction(
  message: string,
  action: string,
  detail?: string
): Promise<boolean> {
  const answer = await window.showWarningMessage(
    message,
    { modal: true, detail },
    { title: action },
    { title: l10n.t("Cancel"), isCloseAffordance: true }
  );
  return answer?.title === action;
}
