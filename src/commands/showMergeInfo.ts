import { commands, l10n, Uri, window } from "vscode";
import { Repository } from "../repository";
import { handleSvnError } from "../svnErrorHandler";
import { tempSvnFs } from "../temp_svn_fs";
import { Command } from "./command";

/**
 * Merge tracking: for a chosen source branch, report which revisions are
 * already merged into the current working-copy branch and which are still
 * eligible — the two lists `svn mergeinfo` maintains — as a document the
 * user can read, copy from, and close.
 */
export class ShowMergeInfo extends Command {
  constructor() {
    super("svn.showMergeInfo", { repository: true });
  }

  public async execute(repository: Repository) {
    let branches: string[];
    try {
      branches = await repository.getBranches();
    } catch (error) {
      await handleSvnError(error, "list", repository.root);
      return;
    }
    if (branches.length === 0) {
      window.showWarningMessage(l10n.t("No branches found."));
      return;
    }

    let repoUrl: string;
    try {
      repoUrl = await repository.getRepoUrl();
    } catch (error) {
      await handleSvnError(error, "info", repository.root);
      return;
    }

    // `repository.currentBranch` is user-facing and may be the short name
    // (`layout.showFullName = false`, e.g. "feature"); the branch list holds
    // repo-relative paths ("branches/feature"). Match the working-copy URL
    // against the listed branches so the comparison is exact either way.
    // URLs arrive percent-encoded while `svn list` names are raw: decode
    // both sides or a branch named "my branch" never matches its own URL
    // and the current branch stays in the candidate list.
    // A literal `%` that is not valid percent-encoding must not kill the
    // command; undecodable input simply compares undecoded.
    const decode = (value: string): string => {
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    };
    const infoUrl = decode(repository.svnInfo?.url ?? "");
    const branchBase = decode(repoUrl.replace(/\/$/, "")) + "/";
    const current =
      branches
        .filter(
          branch =>
            infoUrl === branchBase + branch ||
            infoUrl.startsWith(branchBase + branch + "/")
        )
        .sort((a, b) => b.length - a.length)[0] ?? "";
    const currentLabel =
      current || repository.currentBranch || l10n.t("working copy");
    const candidates = branches.filter(b => b !== current);
    if (candidates.length === 0) {
      window.showInformationMessage(
        l10n.t("No other branches found to compare against.")
      );
      return;
    }
    const pick = await window.showQuickPick(candidates, {
      placeHolder: l10n.t(
        "Source branch to compare against the current branch ({0})",
        currentLabel
      )
    });
    if (!pick) {
      return;
    }

    try {
      const sourceUrl = repoUrl + "/" + pick;
      const [merged, eligible] = await Promise.all([
        repository.mergeinfo(sourceUrl, "merged"),
        repository.mergeinfo(sourceUrl, "eligible")
      ]);

      const report = [
        l10n.t("Merge status: {0} → {1}", pick, currentLabel),
        "",
        l10n.t("## Already merged ({0})", merged.length),
        merged.length > 0 ? merged.join(" ") : l10n.t("(none)"),
        "",
        l10n.t("## Not yet merged / eligible ({0})", eligible.length),
        eligible.length > 0 ? eligible.join(" ") : l10n.t("(none)"),
        ""
      ].join("\n");

      const uri = Uri.parse("tempsvnfs:/mergeinfo.txt");
      tempSvnFs.writeFile(uri, Buffer.from(report, "utf8"), {
        create: true,
        overwrite: true
      });
      await commands.executeCommand<void>("vscode.open", uri);
    } catch (error) {
      await handleSvnError(error, "mergeinfo", repository.root);
    }
  }
}
