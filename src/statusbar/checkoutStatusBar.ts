import { Command, Disposable, Event, EventEmitter, l10n } from "vscode";
import { Operation } from "../common/types";
import { Repository } from "../repository";

export class CheckoutStatusBar {
  private _onDidChange = new EventEmitter<void>();
  get onDidChange(): Event<void> {
    return this._onDidChange.event;
  }
  private disposables: Disposable[] = [];

  constructor(private repository: Repository) {
    repository.onDidChangeStatus(
      this._onDidChange.fire,
      this._onDidChange,
      this.disposables
    );

    repository.onDidChangeOperations(
      this._onDidChange.fire,
      this._onDidChange,
      this.disposables
    );
  }

  get command(): Command | undefined {
    if (!this.repository.currentBranch) {
      return;
    }

    const isSwitchRunning =
      this.repository.operations.isRunning(Operation.SwitchBranch) ||
      this.repository.operations.isRunning(Operation.NewBranch);

    const branch = this.repository.currentBranch;
    const revision = this.repository.currentRevision;
    // `branch@rNNN` (TortoiseSVN / Nifty style): the revision is resolved from
    // the same `svn info` as the branch, so a mixed-revision working copy
    // still shows the base revision at a glance.
    const label = revision ? `${branch}@r${revision}` : branch;

    const title = `$(git-branch) ${label}${
      isSwitchRunning ? ` ${l10n.t("(Switching)")}` : ""
    }`;

    // Click semantics are kept apart from the sync/update item: this entry
    // switches branches, while the adjacent `$(sync)` item updates the
    // working copy (tooltips spell both out).
    return {
      command: "svn.switchBranch",
      tooltip: revision
        ? l10n.t("Switch Branch… (current revision r{0})", revision)
        : l10n.t("Switch Branch…"),
      title,
      arguments: [this.repository.sourceControl]
    };
  }

  public dispose(): void {
    this.disposables.forEach(d => d.dispose());
  }
}
