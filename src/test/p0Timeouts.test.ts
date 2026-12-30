import * as assert from "assert";
import { ConfigurationTarget, workspace } from "vscode";
import { configuration } from "../helpers/configuration";
import {
  classifySvnCommand,
  getSvnTimeout,
  resolveSvnTimeout
} from "../helpers/timeouts";
import { Svn, svnErrorCodes } from "../svn";
import SvnError from "../svnError";

/**
 * P0: configurable SVN command timeouts (local / network / status).
 *
 * The decision table is tested without spawning, and the timeout path itself
 * is exercised with a real long-running child process (`ping`/`sleep`) so a
 * regression that stops killing the process tree would still fail here.
 */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const sleeper = (seconds = 30) =>
  process.platform === "win32"
    ? {
        path: process.env.COMSPEC || "cmd.exe",
        args: ["/c", `ping -n ${seconds} 127.0.0.1 & rem`]
      }
    : { path: "/bin/sh", args: ["-c", `sleep ${seconds} & wait`] };

const quick = () =>
  process.platform === "win32"
    ? {
        path: process.env.COMSPEC || "cmd.exe",
        args: ["/c", "ver & rem"]
      }
    : { path: "/bin/sh", args: ["-c", "true #"] };

suite("P0 command timeouts", () => {
  const originalGet = configuration.get.bind(configuration);

  teardown(() => {
    configuration.get = originalGet;
  });

  test("classifies local, network and status commands with aliases", () => {
    assert.strictEqual(classifySvnCommand(["status"]), "status");
    assert.strictEqual(classifySvnCommand(["stat"]), "status");
    assert.strictEqual(classifySvnCommand(["st"]), "status");
    assert.strictEqual(classifySvnCommand(["STATUS"]), "status");

    for (const command of [
      "update",
      "up",
      "commit",
      "ci",
      "checkout",
      "co",
      "switch",
      "sw",
      "merge",
      "log",
      "blame",
      "annotate",
      "praise",
      "cat",
      "export",
      "import",
      "copy",
      "cp",
      "move",
      "mv",
      "delete",
      "del",
      "rm",
      "mkdir",
      "lock",
      "unlock",
      "relocate",
      "list",
      "ls"
    ]) {
      assert.strictEqual(
        classifySvnCommand([command]),
        "network",
        `${command} should use the network timeout`
      );
    }

    for (const command of ["info", "diff", "propget", "propset", "revert"]) {
      assert.strictEqual(
        classifySvnCommand([command]),
        "local",
        `${command} should use the local timeout`
      );
    }

    assert.strictEqual(classifySvnCommand([]), "local");
    assert.strictEqual(classifySvnCommand([""]), "local");
  });

  test("resolveSvnTimeout follows the command category", () => {
    configuration.get = (<T>(section: string, defaultValue?: T): T => {
      const values: Record<string, number> = {
        "timeout.local": 111,
        "timeout.network": 222,
        "timeout.status": 333
      };
      return (values[section] ?? defaultValue) as T;
    }) as typeof configuration.get;

    assert.strictEqual(resolveSvnTimeout(["info"]), 111);
    assert.strictEqual(resolveSvnTimeout(["blame", "file"]), 222);
    assert.strictEqual(resolveSvnTimeout(["status", "--xml"]), 333);
  });

  test("getSvnTimeout returns defaults, accepts 0 and rejects invalid values", () => {
    const check = (configured: unknown) => {
      configuration.get = (<T>(_section: string, defaultValue?: T): T =>
        (configured === undefined
          ? defaultValue
          : configured) as T) as typeof configuration.get;
      return {
        local: getSvnTimeout("local"),
        network: getSvnTimeout("network"),
        status: getSvnTimeout("status")
      };
    };

    // Defaults when the setting resolves to the caller's default.
    const defaults = check(undefined);
    assert.strictEqual(defaults.local, 120000);
    assert.strictEqual(defaults.network, 300000);
    assert.strictEqual(defaults.status, 120000);

    // 0 explicitly disables the timeout for the category.
    assert.deepStrictEqual(check(0), { local: 0, network: 0, status: 0 });

    // Fractional values are floored to whole milliseconds.
    assert.deepStrictEqual(check(1234.9), {
      local: 1234,
      network: 1234,
      status: 1234
    });

    // Invalid settings fall back to the category default.
    for (const invalid of [-1, -100, NaN, Infinity, -Infinity, "500", null]) {
      const result = check(invalid);
      assert.deepStrictEqual(
        result,
        { local: 120000, network: 300000, status: 120000 },
        `invalid configured value ${String(invalid)} must fall back`
      );
    }
  });

  test("a configured timeout applies when options.timeout is omitted", async function () {
    this.timeout(20000);
    const key = "timeout.local";
    const original = workspace
      .getConfiguration("svn")
      .inspect<number>(key)?.globalValue;

    try {
      await workspace
        .getConfiguration("svn")
        .update(key, 300, ConfigurationTarget.Global);

      // Wait for the module-level configuration wrapper to observe the change.
      const deadline = Date.now() + 3000;
      while (getSvnTimeout("local") !== 300 && Date.now() < deadline) {
        await delay(25);
      }
      assert.strictEqual(getSvnTimeout("local"), 300);

      const { path, args } = sleeper(30);
      const svn = new Svn({ svnPath: path, version: "1.9" });
      const started = Date.now();
      await assert.rejects(
        svn.exec(process.cwd(), [...args], { log: false }),
        (error: any) => {
          assert.ok(error instanceof SvnError);
          assert.strictEqual(error.svnErrorCode, svnErrorCodes.TimedOut);
          assert.match(error.message, /timed out after 300ms/);
          return true;
        }
      );
      assert.ok(
        Date.now() - started < 15000,
        "the configured timeout kills the process instead of waiting it out"
      );
    } finally {
      await workspace
        .getConfiguration("svn")
        .update(key, original, ConfigurationTarget.Global);
      const deadline = Date.now() + 3000;
      while (getSvnTimeout("local") !== 120000 && Date.now() < deadline) {
        await delay(25);
      }
    }
  });

  test("a configured timeout of 0 disables the kill", async function () {
    this.timeout(20000);
    const key = "timeout.local";
    const original = workspace
      .getConfiguration("svn")
      .inspect<number>(key)?.globalValue;

    try {
      await workspace
        .getConfiguration("svn")
        .update(key, 0, ConfigurationTarget.Global);
      const deadline = Date.now() + 3000;
      while (getSvnTimeout("local") !== 0 && Date.now() < deadline) {
        await delay(25);
      }
      assert.strictEqual(getSvnTimeout("local"), 0);

      const { path, args } = sleeper(2);
      const svn = new Svn({ svnPath: path, version: "1.9" });
      const result = await svn.exec(process.cwd(), [...args], {
        log: false
      });
      assert.strictEqual(result.exitCode, 0);
    } finally {
      await workspace
        .getConfiguration("svn")
        .update(key, original, ConfigurationTarget.Global);
      const deadline = Date.now() + 3000;
      while (getSvnTimeout("local") !== 120000 && Date.now() < deadline) {
        await delay(25);
      }
    }
  });

  test("explicit options.timeout wins and execBuffer times out the same way", async function () {
    this.timeout(20000);
    const svn = new Svn({ svnPath: sleeper(30).path, version: "1.9" });
    const { args } = sleeper(30);

    await assert.rejects(
      svn.execBuffer(process.cwd(), [...args], { timeout: 300, log: false }),
      (error: any) => {
        assert.ok(error instanceof SvnError);
        assert.strictEqual(error.svnErrorCode, svnErrorCodes.TimedOut);
        assert.match(
          error.message,
          /svn \/c timed out after 300ms|timed out after 300ms/
        );
        return true;
      }
    );

    // The timeout timer is disposed: a normal command still completes.
    const ok = quick();
    const result = await svn.exec(process.cwd(), [...ok.args], {
      timeout: 5000,
      log: false
    });
    assert.strictEqual(result.exitCode, 0);
  });

  test("aborting still wins over an explicit timeout", async function () {
    this.timeout(20000);
    const { path, args } = sleeper(30);
    const svn = new Svn({ svnPath: path, version: "1.9" });
    const controller = new AbortController();
    const pending = svn.exec(process.cwd(), [...args], {
      timeout: 10000,
      signal: controller.signal,
      log: false
    });
    await delay(300);
    controller.abort();
    await assert.rejects(
      pending,
      (error: any) => error.svnErrorCode === svnErrorCodes.Cancelled
    );
  });
});
