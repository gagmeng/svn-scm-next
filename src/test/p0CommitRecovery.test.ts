import * as assert from "assert";
import { l10n, window } from "vscode";
import {
  commitWithOutOfDateRecovery,
  isOutOfDateError,
  offerUpdateForOutOfDateCommit
} from "../helpers/commitRecovery";
import type { Repository } from "../repository";
import { svnErrorCodes } from "../svn";
import SvnError from "../svnError";

/**
 * P0: commit out-of-date recovery.
 *
 * The prompt/retry logic is tested against a stub repository and stubbed
 * `window.showWarningMessage` / `showInformationMessage` so each choice
 * (Retry, Update Only, Cancel, dismiss, update failure) is pinned without
 * depending on timing. `isOutOfDateError` covers both the structured SVN
 * error codes and the stderr fallback for wrapped errors.
 */
function outOfDateError(code = svnErrorCodes.OutOfDate): SvnError {
  return new SvnError({
    message: "Failed to execute svn",
    stderr: "svn: E155011: Commit failed (details follow):",
    stderrFormated: "Commit failed (details follow):",
    exitCode: 1,
    svnErrorCode: code,
    svnCommand: "commit"
  });
}

function fakeRepository(overrides: { update?: () => Promise<string> } = {}) {
  const calls: Array<{ ignoreExternals: boolean; cancellable: boolean }> = [];
  const repository = {
    root: "/wc",
    workspaceRoot: "/wc",
    updateRevision: async (ignoreExternals: boolean, cancellable: boolean) => {
      calls.push({ ignoreExternals, cancellable });
      if (overrides.update) {
        return overrides.update();
      }
      return "Updated to revision 2.";
    }
  };
  return { repository: repository as unknown as Repository, calls };
}

suite("P0 commit out-of-date recovery", () => {
  const originalWarn = window.showWarningMessage;
  const originalInfo = window.showInformationMessage;
  const originalError = window.showErrorMessage;

  teardown(() => {
    window.showWarningMessage = originalWarn;
    window.showInformationMessage = originalInfo;
    window.showErrorMessage = originalError;
  });

  test("recognises E155011, E160028, E170004 and the stderr fallback", () => {
    assert.strictEqual(isOutOfDateError(outOfDateError("E155011")), true);
    assert.strictEqual(isOutOfDateError(outOfDateError("E160028")), true);
    assert.strictEqual(isOutOfDateError(outOfDateError("E170004")), true);

    // Same failure wrapped in another outer code still matches on stderr.
    assert.strictEqual(
      isOutOfDateError(
        new SvnError({
          message: "Failed",
          stderrFormated: "File 'a.txt' is out of date",
          svnErrorCode: "E999999"
        })
      ),
      true
    );
    assert.strictEqual(
      isOutOfDateError(
        new SvnError({ message: "Failed", stderr: "svn: E155011: out of date" })
      ),
      true
    );

    assert.strictEqual(
      isOutOfDateError(outOfDateError("E170001")),
      false,
      "an unrelated SVN error is not an out-of-date failure"
    );
    assert.strictEqual(isOutOfDateError(new Error("out of date")), false);
    assert.strictEqual(isOutOfDateError("out of date"), false);
    assert.strictEqual(isOutOfDateError(undefined), false);
  });

  test("a non-out-of-date error returns undefined without prompting", async () => {
    let prompted = false;
    window.showWarningMessage = (async () => {
      prompted = true;
      return undefined;
    }) as any;
    const { repository } = fakeRepository();

    const result = await offerUpdateForOutOfDateCommit(
      repository,
      outOfDateError("E170001")
    );
    assert.strictEqual(result, undefined);
    assert.strictEqual(prompted, false);
  });

  test("Update and Retry updates once and reports retry", async () => {
    const retryLabel = l10n.t("Update and Retry");
    let prompt:
      | { message: string; options: Record<string, unknown>; items: unknown[] }
      | undefined;
    window.showWarningMessage = (async (
      message: string,
      options: Record<string, unknown>,
      ...items: unknown[]
    ) => {
      prompt = { message, options, items };
      return retryLabel;
    }) as any;
    const { repository, calls } = fakeRepository();

    const result = await offerUpdateForOutOfDateCommit(
      repository,
      outOfDateError()
    );
    assert.strictEqual(result, "retry");
    // The manifest default of `svn.update.ignoreExternals` is true, so the
    // recovery update follows the same policy as the regular Update command.
    assert.deepStrictEqual(calls, [
      { ignoreExternals: true, cancellable: true }
    ]);
    assert.ok(prompt);
    assert.strictEqual(prompt.options.modal, true);
    assert.deepStrictEqual(prompt.items, [
      l10n.t("Update and Retry"),
      l10n.t("Update Only")
    ]);
    assert.match(prompt.message, /out of date/i);
  });

  test("Update Only updates and reports updated", async () => {
    const updateOnlyLabel = l10n.t("Update Only");
    const messages: string[] = [];
    window.showWarningMessage = (async () => updateOnlyLabel) as any;
    window.showInformationMessage = ((message: string) => {
      messages.push(message);
      return Promise.resolve(undefined);
    }) as any;
    const { repository, calls } = fakeRepository();

    const result = await offerUpdateForOutOfDateCommit(
      repository,
      outOfDateError()
    );
    assert.strictEqual(result, "updated");
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(messages.length, 1);
    assert.match(messages[0], /updated/i);
  });

  for (const choice of ["Cancel", "dismiss"]) {
    test(`${choice} returns cancelled without updating`, async () => {
      window.showWarningMessage = (async () =>
        choice === "dismiss" ? undefined : l10n.t("Cancel")) as any;
      const { repository, calls } = fakeRepository();

      const result = await offerUpdateForOutOfDateCommit(
        repository,
        outOfDateError()
      );
      assert.strictEqual(result, "cancelled");
      assert.strictEqual(calls.length, 0);
    });
  }

  test("a failed update is reported and returns cancelled", async () => {
    window.showWarningMessage = (async () => l10n.t("Update and Retry")) as any;
    const errors: string[] = [];
    window.showErrorMessage = ((message: string) => {
      errors.push(message);
      return Promise.resolve(undefined);
    }) as any;
    const { repository } = fakeRepository({
      update: async () => {
        throw new SvnError({
          message: "Failed to execute svn",
          stderr: "svn: E170013: Unable to connect",
          stderrFormated: "Unable to connect",
          svnErrorCode: "E170013"
        });
      }
    });

    const result = await offerUpdateForOutOfDateCommit(
      repository,
      outOfDateError()
    );
    assert.strictEqual(result, "cancelled");
    assert.deepStrictEqual(errors, ["Unable to connect"]);
  });

  test("a failed batch update is reported to the batch, not counted as a skip", async () => {
    let detail: string | undefined;
    window.showWarningMessage = (async (
      _message: string,
      options: { detail?: string }
    ) => {
      detail = options.detail;
      return l10n.t("Update and Retry");
    }) as typeof window.showWarningMessage;
    const { repository } = fakeRepository({
      async update() {
        throw new Error("update failed");
      }
    });
    await assert.rejects(
      commitWithOutOfDateRecovery(
        repository,
        async () => {
          throw outOfDateError();
        },
        true
      ),
      /update failed/
    );
    assert.equal(detail, repository.workspaceRoot);
  });

  test("a cancelled update shows the cancelled notice, not an error", async () => {
    window.showWarningMessage = (async () => l10n.t("Update and Retry")) as any;
    const infos: string[] = [];
    const errors: string[] = [];
    window.showInformationMessage = ((message: string) => {
      infos.push(message);
      return Promise.resolve(undefined);
    }) as any;
    window.showErrorMessage = ((message: string) => {
      errors.push(message);
      return Promise.resolve(undefined);
    }) as any;
    const { repository } = fakeRepository({
      update: async () => {
        throw new SvnError({
          message: "cancelled",
          svnErrorCode: svnErrorCodes.Cancelled
        });
      }
    });

    const result = await offerUpdateForOutOfDateCommit(
      repository,
      outOfDateError()
    );
    assert.strictEqual(result, "cancelled");
    assert.deepStrictEqual(infos, [l10n.t("Update cancelled.")]);
    assert.deepStrictEqual(errors, []);
  });

  test("commitWithOutOfDateRecovery retries exactly once after an update", async () => {
    window.showWarningMessage = (async () => l10n.t("Update and Retry")) as any;
    const { repository, calls } = fakeRepository();
    let attempts = 0;

    const result = await commitWithOutOfDateRecovery(repository, async () => {
      attempts++;
      if (attempts === 1) {
        throw outOfDateError();
      }
      return "1 file commited: revision 3.";
    });

    assert.strictEqual(result, "1 file commited: revision 3.");
    assert.strictEqual(attempts, 2);
    assert.strictEqual(calls.length, 1);
  });

  test("a second out-of-date failure is not retried again", async () => {
    window.showWarningMessage = (async () => l10n.t("Update and Retry")) as any;
    const { repository, calls } = fakeRepository();
    let attempts = 0;

    await assert.rejects(
      commitWithOutOfDateRecovery(repository, async () => {
        attempts++;
        throw outOfDateError();
      }),
      (error: any) => error.svnErrorCode === svnErrorCodes.OutOfDate
    );

    assert.strictEqual(attempts, 2);
    assert.strictEqual(calls.length, 1);
  });

  test("non-out-of-date errors propagate without a retry", async () => {
    let prompted = false;
    window.showWarningMessage = (async () => {
      prompted = true;
      return undefined;
    }) as any;
    const { repository } = fakeRepository();
    let attempts = 0;

    await assert.rejects(
      commitWithOutOfDateRecovery(repository, async () => {
        attempts++;
        throw outOfDateError("E170001");
      }),
      (error: any) => error.svnErrorCode === "E170001"
    );

    assert.strictEqual(attempts, 1);
    assert.strictEqual(prompted, false);
  });

  test("Update Only resolves to undefined without a second attempt", async () => {
    window.showWarningMessage = (async () => l10n.t("Update Only")) as any;
    window.showInformationMessage = (async () => undefined) as any;
    const { repository } = fakeRepository();
    let attempts = 0;

    const result = await commitWithOutOfDateRecovery(repository, async () => {
      attempts++;
      throw outOfDateError();
    });

    assert.strictEqual(result, undefined);
    assert.strictEqual(attempts, 1);
  });

  test("Cancel resolves to undefined without an update or retry", async () => {
    window.showWarningMessage = (async () => l10n.t("Cancel")) as any;
    const { repository, calls } = fakeRepository();
    let attempts = 0;

    const result = await commitWithOutOfDateRecovery(repository, async () => {
      attempts++;
      throw outOfDateError();
    });

    assert.strictEqual(result, undefined);
    assert.strictEqual(attempts, 1);
    assert.strictEqual(calls.length, 0);
  });
});
