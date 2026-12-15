import * as assert from "assert";
import { Svn, svnErrorCodes } from "../svn";

/**
 * Cancellation of a running SVN process.
 *
 * A cancelled update must be distinguishable from a failed one: the command
 * layer reports "cancelled" instead of an error, and `Repository.run` skips the
 * status refresh of a half-applied working copy. That distinction lives in
 * `Svn.exec`, keyed on `signal.aborted` because the killed process also exits
 * non-zero.
 */

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * A process that stays alive long enough to be killed.
 *
 * `Svn.exec` appends `--non-interactive` and friends to the argument list, so
 * the "fake svn" has to tolerate unknown trailing arguments. `ping` does not
 * (`ping: unrecognized option`) and exits in milliseconds, which made the
 * abort race against an already-finished process. `cmd /c … & rem` swallows
 * everything after it, letting the real command run untouched.
 */
const sleeper = () =>
  process.platform === "win32"
    ? {
        path: process.env.COMSPEC || "cmd.exe",
        args: ["/c", "ping -n 30 127.0.0.1 & rem"]
      }
    : { path: "/bin/sh", args: ["-c", "sleep 30 #"] };

suite("SVN process cancellation", () => {
  test("aborting kills the process and reports cancellation", async function () {
    this.timeout(20000);
    const { path, args } = sleeper();
    const svn = new Svn({ svnPath: path, version: "1.9" });

    const controller = new AbortController();
    const started = Date.now();
    const pending = svn.exec(process.cwd(), args, {
      signal: controller.signal,
      log: false
    });
    // Let the process spawn, then abort mid-flight.
    await delay(300);
    controller.abort();
    assert.equal(controller.signal.aborted, true, "the signal is aborted");

    await assert.rejects(pending, (error: any) => {
      assert.equal(
        error.svnErrorCode,
        svnErrorCodes.Cancelled,
        `cancellation must be its own error code, got ${error.svnErrorCode}: ${error.message}`
      );
      return true;
    });
    assert.ok(
      Date.now() - started < 15000,
      "the process is killed rather than waited out"
    );
  });

  test("an already-aborted signal never lets the command finish", async function () {
    this.timeout(20000);
    const { path, args } = sleeper();
    const svn = new Svn({ svnPath: path, version: "1.9" });

    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      svn.exec(process.cwd(), args, {
        signal: controller.signal,
        log: false
      }),
      (error: any) => error.svnErrorCode === svnErrorCodes.Cancelled
    );
  });

  test("a normal run is not reported as cancelled", async () => {
    // 用系统上必然存在、且能立即退出的命令。`Svn.exec` 会给参数追加
    // `--non-interactive`，因此和 `sleeper` 一样用 `& rem` 把追加参数吃掉。
    const { path, args } =
      process.platform === "win32"
        ? { path: process.env.COMSPEC || "cmd.exe", args: ["/c", "ver & rem"] }
        : { path: "/bin/sh", args: ["-c", "true #"] };
    const svn = new Svn({ svnPath: path, version: "1.9" });
    const controller = new AbortController();

    const result = await svn.exec(process.cwd(), args, {
      signal: controller.signal,
      log: false
    });

    assert.equal(result.exitCode, 0);
    assert.equal(controller.signal.aborted, false);
  });
});
