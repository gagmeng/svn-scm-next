import { Uri, window, l10n, QuickPickItem } from "vscode";
import { stat } from "../fs";
import { handleSvnError } from "../svnErrorHandler";
import { Command } from "./command";

/** Full standard keyword list from `svn help propset`. */
const KEYWORDS = [
  "URL",
  "HeadURL",
  "Author",
  "LastChangedBy",
  "Date",
  "LastChangedDate",
  "Rev",
  "Revision",
  "LastChangedRevision",
  "Id",
  "Header"
];

/** Custom keywords use `Name=format` (e.g. `MyKeyword=%r%_%a%_%P`). */
const CUSTOM_KEYWORD =
  /^[A-Za-z][A-Za-z0-9_-]*=(%(?:[abdrDuPRIH%_]|H|I)|[^%])+$/;

export function isValidKeyword(word: string): boolean {
  return KEYWORDS.includes(word) || CUSTOM_KEYWORD.test(word);
}

const EOL_STYLES = ["native", "LF", "CRLF", "CR"];

interface EolPickItem extends QuickPickItem {
  remove?: boolean;
}

/**
 * Edit the file-level SVN properties `svn:needs-lock`, `svn:eol-style` and
 * `svn:keywords` of one file. (`svn:ignore`/`svn:externals` live on
 * directories and have their own commands.)
 */
export class EditFileProperties extends Command {
  constructor() {
    super("svn.editFileProperties");
  }

  public async execute(resourceUri?: Uri) {
    let uri: Uri | undefined = resourceUri;
    if (!uri) {
      uri = this.getUriFromActiveTab();
    }
    if (!uri) {
      uri = window.activeTextEditor?.document.uri;
    }
    if (!uri) {
      window.showErrorMessage(l10n.t("No file is currently open"));
      return;
    }
    if (uri.scheme !== "file") {
      window.showErrorMessage(
        l10n.t("Can only edit properties of files from the file system")
      );
      return;
    }

    await this.runByRepository(uri, async (repository, resource) => {
      if (!repository) {
        return;
      }
      const filePath = resource.fsPath;
      try {
        const entry = await stat(filePath);
        if (!entry.isFile()) {
          window.showErrorMessage(l10n.t("This target is not a file"));
          return;
        }
      } catch {
        window.showErrorMessage(l10n.t("This target is not a file"));
        return;
      }

      const propPick = await window.showQuickPick(
        [
          {
            label: "svn:needs-lock",
            description: l10n.t("Require a lock before editing (read-only)")
          },
          {
            label: "svn:eol-style",
            description: l10n.t("Line-ending normalization")
          },
          {
            label: "svn:keywords",
            description: l10n.t("$Id$ / $Date$ / … expansion")
          }
        ],
        { placeHolder: l10n.t("Property to edit on {0}", filePath) }
      );
      if (!propPick) {
        return;
      }

      try {
        switch (propPick.label) {
          case "svn:needs-lock":
            await this.editNeedsLock(repository, filePath);
            break;
          case "svn:eol-style":
            await this.editEolStyle(repository, filePath);
            break;
          case "svn:keywords":
            await this.editKeywords(repository, filePath);
            break;
        }
      } catch (error) {
        await handleSvnError(error, "propset", repository.root);
      }
    });
  }

  private async currentValue(
    repository: import("../repository").Repository,
    prop: string,
    filePath: string
  ): Promise<string> {
    // `propgetOptional` returns undefined only for "property not set"; real
    // failures (unversioned target, network, permissions) propagate to the
    // error handler instead of being misread as an empty property.
    const value = await repository.propgetOptional(prop, filePath);
    return (value ?? "").trim();
  }

  private async editNeedsLock(
    repository: import("../repository").Repository,
    filePath: string
  ) {
    const current = await repository.propgetOptional(
      "svn:needs-lock",
      filePath
    );
    if (current !== undefined) {
      await repository.propdel("svn:needs-lock", filePath);
      window.showInformationMessage(
        l10n.t("svn:needs-lock removed from {0}", filePath)
      );
    } else {
      // Conventional marker value; any non-empty value enables the behaviour.
      await repository.propset("svn:needs-lock", "*", filePath);
      window.showInformationMessage(
        l10n.t("svn:needs-lock set on {0}", filePath)
      );
    }
  }

  private async editEolStyle(
    repository: import("../repository").Repository,
    filePath: string
  ) {
    const current = await this.currentValue(
      repository,
      "svn:eol-style",
      filePath
    );
    const items: EolPickItem[] = [
      ...EOL_STYLES.map(style => ({
        label: style,
        description: style === current ? l10n.t("(current)") : undefined
      })),
      { label: l10n.t("$(trash) Remove property"), remove: true }
    ];
    const pick = await window.showQuickPick(items, {
      placeHolder: l10n.t(
        "svn:eol-style on {0} (current: {1})",
        filePath,
        current || l10n.t("unset")
      )
    });
    if (!pick) {
      return;
    }
    if (pick.remove) {
      await repository.propdel("svn:eol-style", filePath);
      window.showInformationMessage(
        l10n.t("svn:eol-style removed from {0}", filePath)
      );
    } else {
      await repository.propset("svn:eol-style", pick.label, filePath);
      window.showInformationMessage(
        l10n.t("svn:eol-style set to {0} on {1}", pick.label, filePath)
      );
    }
  }

  private async editKeywords(
    repository: import("../repository").Repository,
    filePath: string
  ) {
    const current = await this.currentValue(
      repository,
      "svn:keywords",
      filePath
    );
    const input = await window.showInputBox({
      prompt: l10n.t(
        "Space-separated keywords ({0}); Name=format defines a custom keyword; empty input removes the property",
        KEYWORDS.join(" ")
      ),
      value: current,
      validateInput: value => {
        const invalid = value.split(/\s+/).filter(w => w && !isValidKeyword(w));
        return invalid.length > 0
          ? l10n.t("Unknown keyword(s): {0}", invalid.join(", "))
          : undefined;
      }
    });
    if (input === undefined) {
      return;
    }
    const next = input
      .split(/\s+/)
      .filter(w => w.length > 0)
      .join(" ");
    if (!next) {
      await repository.propdel("svn:keywords", filePath);
      window.showInformationMessage(
        l10n.t("svn:keywords removed from {0}", filePath)
      );
    } else {
      await repository.propset("svn:keywords", next, filePath);
      window.showInformationMessage(
        l10n.t("svn:keywords updated on {0}: {1}", filePath, next)
      );
    }
  }
}
