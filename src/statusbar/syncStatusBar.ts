import { Command, Disposable, Event, EventEmitter, l10n } from "vscode";
import { Operation } from "../common/types";
import type { Repository } from "../repository";
import { isReadOnly } from "../util";

/** Use the same operation names in the SCM status bar and cancellable progress. */
export function operationTitle(operation: Operation): string {
  switch (operation) {
    case Operation.Update:
      return l10n.t("Updating from the repository…");
    case Operation.Commit:
      return l10n.t("Committing changes…");
    case Operation.Merge:
      return l10n.t("Merging…");
    case Operation.ApplyPatch:
      return l10n.t("Applying patch…");
    case Operation.SwitchBranch:
    case Operation.NewBranch:
      return l10n.t("Switching branch…");
    case Operation.Revert:
      return l10n.t("Reverting…");
    case Operation.CleanUp:
      return l10n.t("Cleaning up the working copy…");
    case Operation.Status:
      return l10n.t("Checking the working copy…");
    case Operation.StatusRemote:
      return l10n.t("Checking remote updates...");
    default:
      return l10n.t("Running SVN…");
  }
}

/** Both the incoming view and the status bar describe the same path snapshot. */
export function remoteChangeSummary(
  repository: Pick<
    Repository,
    "remoteCheck" | "remotePollingEnabled" | "remoteChangedFiles"
  >
): string {
  const {
    remoteCheck,
    remotePollingEnabled,
    remoteChangedFiles: count
  } = repository;
  if (remoteCheck.kind === "checking")
    return operationTitle(Operation.StatusRemote);
  if (remoteCheck.kind === "unchecked") {
    return remotePollingEnabled
      ? l10n.t("Remote changes not checked yet")
      : l10n.t("Automatic remote checks disabled");
  }

  const result =
    count === 0
      ? l10n.t("No remote changes")
      : count === 1
        ? l10n.t("1 remote change path")
        : l10n.t("{0} remote change paths", count);
  if (remoteCheck.kind === "failed") {
    return remoteCheck.hasResult
      ? l10n.t("Remote check failed · Last result: {0}", result)
      : l10n.t("Remote check failed");
  }
  return remotePollingEnabled
    ? result
    : l10n.t("Automatic checks disabled · Last result: {0}", result);
}

export class SyncStatusBar {
  private _onDidChange = new EventEmitter<void>();
  get onDidChange(): Event<void> {
    return this._onDidChange.event;
  }
  private disposables: Disposable[] = [];

  constructor(private repository: Repository) {
    // Read live state in `command`: operation events can arrive before the
    // first local status, and a failed remote check emits no local status.
    for (const event of [
      repository.onDidChangeStatus,
      repository.onDidChangeOperations,
      repository.onDidChangeRemoteCheck
    ]) {
      event(this._onDidChange.fire, this._onDidChange, this.disposables);
    }
  }

  get command(): Command {
    const { operations, remoteCheck, remoteChangedFiles } = this.repository;
    let icon = "$(sync)";
    let text = "";
    let command = "";
    let tooltip: string;

    if (!operations.isIdle() || remoteCheck.kind === "checking") {
      // Don't offer a second update while a write or status scan is in flight.
      icon = "$(sync~spin)";
      if (
        operations.isRunning(Operation.SwitchBranch) ||
        operations.isRunning(Operation.NewBranch)
      ) {
        tooltip = operationTitle(Operation.SwitchBranch);
      } else if (operations.isRunning(Operation.Update)) {
        tooltip = l10n.t("Updating Revision...");
      } else if (operations.isRunning(Operation.Merge)) {
        tooltip = operationTitle(Operation.Merge);
      } else if (
        operations.isRunning(Operation.StatusRemote) ||
        remoteCheck.kind === "checking"
      ) {
        tooltip = operationTitle(Operation.StatusRemote);
      } else {
        const running = operations
          .getRunningOperations()
          .filter(op => !isReadOnly(op));
        text = l10n.t("Running");
        tooltip = running.map(operationTitle).join(" · ");
      }
    } else if (this.repository.needCleanUp) {
      command = "svn.cleanup";
      icon = "$(alert)";
      text = l10n.t("Need cleanup");
      tooltip = l10n.t("Run cleanup command");
    } else if (this.repository.isIncomplete) {
      command = "svn.finishCheckout";
      icon = "$(issue-reopened)";
      text = l10n.t("Incomplete (Need finish checkout)");
      tooltip = l10n.t("Run update to complete");
    } else {
      command = "svn.update";
      if (remoteChangedFiles > 0) {
        icon = "$(cloud-download)";
        text = `${remoteChangedFiles}↓`;
      }
      if (remoteCheck.kind === "failed") icon = "$(warning)";
      tooltip = l10n.t(
        "{0} · Click to update this working copy",
        remoteChangeSummary(this.repository)
      );
    }

    return {
      command,
      title: [icon, text].join(" ").trim(),
      tooltip,
      arguments: [this.repository]
    };
  }

  public dispose(): void {
    this.disposables.forEach(d => d.dispose());
    this._onDidChange.dispose();
  }
}
