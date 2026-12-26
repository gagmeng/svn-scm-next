import * as path from "path";
import { l10n, window } from "vscode";
import type { SvnDepth } from "../common/types";
import { lstat } from "../fs";
import type { Repository } from "../repository";
import { fixPegRevision } from "../util";
import { confirmAction } from "./confirm";

interface RevertGroup {
  repository: Repository;
  paths: string[];
}

async function targetKind(repository: Repository, target: string) {
  try {
    return (await lstat(target)).isDirectory() ? "dir" : "file";
  } catch {
    // 已删除的目录也可还原，不能因为磁盘上不存在就将其算作文件。
    try {
      return (await repository.getInfo(fixPegRevision(target))).kind;
    } catch {
      return undefined;
    }
  }
}

/** 只确认已分配到工作副本的目标，返回确认时展示的最终深度。 */
export async function confirmRevert(groups: RevertGroup[]) {
  if (!groups.length) return;
  let files = 0;
  let folders = 0;
  let unknown = 0;
  const copies: string[] = [];
  for (const { repository, paths } of groups) {
    for (const target of paths) {
      const kind = await targetKind(repository, target);
      if (kind === "dir") folders++;
      else if (kind === "file") files++;
      else unknown++;
    }
    const root = repository.workspaceRoot;
    const preview = paths
      .slice(0, 5)
      .map(target => path.relative(root, target) || ".");
    if (preview.length < paths.length) preview.push("…");
    copies.push(
      l10n.t("Working copy: {0} ({1} selected path(s))", root, paths.length) +
        "\n" +
        preview.join("\n")
    );
  }

  const depths: { label: keyof typeof SvnDepth; description: string }[] = [
    {
      label: "empty",
      description: l10n.t("Selected paths only, without children")
    },
    {
      label: "files",
      description: l10n.t("Selected paths and their immediate files only")
    },
    {
      label: "immediates",
      description: l10n.t(
        "Selected paths and their immediate files and folders"
      )
    },
    {
      label: "infinity",
      description: l10n.t("Selected paths and all descendants recursively")
    }
  ];
  const depth =
    folders || unknown
      ? await window.showQuickPick(depths, {
          placeHolder: l10n.t("Select revert depth")
        })
      : depths[0];
  if (!depth) return;

  const scope = [];
  if (files) scope.push(l10n.t("{0} file(s)", files));
  if (folders) scope.push(l10n.t("{0} folder(s)", folders));
  if (unknown) scope.push(l10n.t("{0} path(s) of unknown type", unknown));
  const confirmed = await confirmAction(
    l10n.t(
      "Revert local changes to {0}? Uncommitted changes in this scope will be lost.",
      scope.join(" · ")
    ),
    l10n.t("Revert local changes"),
    [`${depth.description} (${depth.label})`, ...copies].join("\n\n")
  );
  return confirmed ? depth.label : undefined;
}
