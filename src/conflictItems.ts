import { l10n, QuickPickItem } from "vscode";

// label 是 svn resolve --accept 需要的参数，说明单独本地化。
export function getConflictPickOptions(): QuickPickItem[] {
  return [
    { label: "base", description: l10n.t("Use the original BASE revision") },
    {
      label: "working",
      description: l10n.t("Keep the file as resolved in the working copy")
    },
    {
      label: "mine-full",
      description: l10n.t("Keep all local changes and discard incoming changes")
    },
    {
      label: "theirs-full",
      description: l10n.t("Use the incoming file and discard all local changes")
    },
    {
      label: "mine-conflict",
      description: l10n.t("Prefer local changes only in conflicting sections")
    },
    {
      label: "theirs-conflict",
      description: l10n.t(
        "Prefer incoming changes only in conflicting sections"
      )
    }
  ];
}
