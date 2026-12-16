import { l10n, QuickPickItem } from "vscode";

// label 是 svn resolve --accept 需要的参数，说明单独本地化。
export function getConflictPickOptions(
  conflictKind?: "text" | "props" | "tree"
): QuickPickItem[] {
  const all: QuickPickItem[] = [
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

  // `mine-full`/`theirs-full` rewrite whole-file *content*; they are not
  // meaningful answers to a property or tree conflict. `mine-conflict` and
  // `theirs-conflict` pick one side of the conflicted thing itself, which for
  // a tree conflict svn 1.10+ understands as the local/incoming structure.
  if (conflictKind === "props" || conflictKind === "tree") {
    return all.filter(
      pick =>
        pick.label === "working" ||
        pick.label === "base" ||
        pick.label === "mine-conflict" ||
        pick.label === "theirs-conflict"
    );
  }

  return all;
}
