import {
  Command,
  FileDecoration,
  l10n,
  SourceControlResourceDecorations,
  SourceControlResourceState,
  ThemeColor,
  Uri
} from "vscode";
import { PropStatus, Status } from "./common/types";
import { memoize } from "./decorators";
import { configuration } from "./helpers/configuration";

export class Resource implements SourceControlResourceState {
  constructor(
    private _resourceUri: Uri,
    private _type: string,
    private _renameResourceUri?: Uri,
    private _props?: string,
    private _remote: boolean = false,
    /**
     * Which kind of conflict this resource is, when it sits in the conflicts
     * group. Drives the left-click action (the merge editor only understands
     * text conflicts) and which `svn resolve --accept` choices make sense.
     */
    private _conflictKind?: "text" | "props" | "tree"
  ) {}

  @memoize
  get resourceUri(): Uri {
    return this._resourceUri;
  }

  @memoize
  get type(): string {
    return this._type;
  }
  get renameResourceUri(): Uri | undefined {
    return this._renameResourceUri;
  }
  get props(): string | undefined {
    return this._props;
  }

  get remote(): boolean {
    return this._remote;
  }

  get conflictKind(): "text" | "props" | "tree" | undefined {
    return this._conflictKind;
  }

  get decorations(): SourceControlResourceDecorations {
    const tooltip = this.tooltip;
    const strikeThrough = this.strikeThrough;
    const faded = this.faded;

    return {
      strikeThrough,
      faded,
      tooltip
    };
  }

  @memoize
  get command(): Command {
    // A conflicted working copy file opens in the merge editor; the command
    // falls back to a plain open when VS Code lacks the merge editor. Only
    // text conflicts have the mine/theirs artifacts the merge editor reads —
    // a property or tree conflict would open meaningless or missing inputs.
    if (
      !this.remote &&
      this.type === Status.CONFLICTED &&
      (this._conflictKind === undefined || this._conflictKind === "text")
    ) {
      return {
        command: "svn.openMergeEditor",
        title: l10n.t("Open in Merge Editor"),
        arguments: [this]
      };
    }

    const diffHead = configuration.get<boolean>("diff.withHead", true);
    const changesLeftClick = configuration.get<string>(
      "sourceControl.changesLeftClick",
      "open diff"
    );

    if (!this.remote && changesLeftClick === "open") {
      return {
        command: "svn.openFile",
        title: l10n.t("Open File"),
        arguments: [this]
      };
    }

    if (this.remote || diffHead) {
      return {
        command: "svn.openResourceHead",
        title: l10n.t("Open Diff With Head"),
        arguments: [this]
      };
    }

    return {
      command: "svn.openResourceBase",
      title: l10n.t("Open Diff With Base"),
      arguments: [this]
    };
  }

  private get tooltip(): string {
    if (this.type === Status.ADDED && this.renameResourceUri) {
      return l10n.t("Renamed from {0}", this.renameResourceUri.fsPath);
    }

    if (this._conflictKind === "tree") {
      return l10n.t("Tree conflict");
    }

    if (this._conflictKind === "props") {
      return l10n.t("Property conflict");
    }

    if (
      this.type === Status.NORMAL &&
      this.props &&
      this.props !== PropStatus.NONE
    ) {
      return this.props === PropStatus.CONFLICTED
        ? l10n.t("Property conflict")
        : l10n.t("Properties modified");
    }

    return this.statusLabel;
  }

  /**
   * Human-readable status, shared by the tooltip and the source-control
   * hover. The raw enum values stay in `type` for command dispatch.
   */
  private get statusLabel(): string {
    switch (this.type) {
      case Status.MODIFIED:
        return l10n.t("Modified");
      case Status.ADDED:
        return l10n.t("Added");
      case Status.DELETED:
        return l10n.t("Deleted");
      case Status.MISSING:
        return l10n.t("Missing");
      case Status.UNVERSIONED:
        return l10n.t("Unversioned");
      case Status.REPLACED:
        return l10n.t("Replaced");
      case Status.CONFLICTED:
        return l10n.t("Conflicted");
      case Status.IGNORED:
        return l10n.t("Ignored");
      case Status.EXTERNAL:
        return l10n.t("External");
      default:
        return this.type;
    }
  }

  private get strikeThrough(): boolean {
    if (this.type === Status.DELETED) {
      return true;
    }

    return false;
  }

  private get faded(): boolean {
    return false;
  }

  get letter(): string | undefined {
    switch (this.type) {
      case Status.ADDED:
        if (this.renameResourceUri) {
          return "R";
        }
        return "A";
      case Status.CONFLICTED:
        return "C";
      case Status.DELETED:
        return "D";
      case Status.EXTERNAL:
        return "E";
      case Status.IGNORED:
        return "I";
      case Status.MODIFIED:
        return "M";
      case Status.REPLACED:
        return "R";
      case Status.UNVERSIONED:
        return "U";
      case Status.MISSING:
        return "!";
      default:
        return undefined;
    }
  }

  get color(): ThemeColor | undefined {
    switch (this.type) {
      case Status.MODIFIED:
      case Status.REPLACED:
        return new ThemeColor("gitDecoration.modifiedResourceForeground");
      case Status.DELETED:
      case Status.MISSING:
        return new ThemeColor("gitDecoration.deletedResourceForeground");
      case Status.ADDED:
        // 重命名在 `letter` 里是 "R"，颜色也要与其他新增区分开。
        return new ThemeColor(
          this.renameResourceUri
            ? "gitDecoration.renamedResourceForeground"
            : "gitDecoration.addedResourceForeground"
        );
      case Status.UNVERSIONED:
        return new ThemeColor("gitDecoration.untrackedResourceForeground");
      case Status.EXTERNAL:
      case Status.IGNORED:
        return new ThemeColor("gitDecoration.ignoredResourceForeground");
      case Status.CONFLICTED:
        return new ThemeColor("gitDecoration.conflictingResourceForeground");
      default:
        return undefined;
    }
  }

  get priority(): number {
    switch (this.type) {
      case Status.MODIFIED:
        return 2;
      case Status.IGNORED:
        return 3;
      case Status.DELETED:
      case Status.ADDED:
      case Status.REPLACED:
      case Status.MISSING:
        return 4;
      default:
        return 1;
    }
  }

  get resourceDecoration(): FileDecoration {
    const res = new FileDecoration(this.letter, this.tooltip, this.color);
    res.propagate = this.type !== Status.DELETED;
    return res;
  }
}
