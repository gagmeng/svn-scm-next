import * as assert from "assert";
import { getEventListeners } from "events";
import { killProcess, Svn, svnErrorCodes } from "../svn";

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
    : { path: "/bin/sh", args: ["-c", "sleep 30 & wait"] };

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

  for (const method of ["exec", "execBuffer"] as const) {
    test(`${method}：预取消不启动程序，启动失败后清理取消监听`, async () => {
      const svn = new Svn({
        svnPath: "svn-does-not-exist-round6",
        version: "1.9"
      });
      const controller = new AbortController();
      const { signal } = controller;
      await assert.rejects(
        svn[method](process.cwd(), ["status"], { signal, timeout: 30000 }),
        { code: "ENOENT" }
      );
      assert.strictEqual(getEventListeners(signal, "abort").length, 0);
      controller.abort();
      await assert.rejects(svn[method](process.cwd(), ["status"], { signal }), {
        svnErrorCode: svnErrorCodes.Cancelled
      });
    });
  }

  test("二进制命令在收到流式输出后取消，清除监听并保留取消原因", async function () {
    this.timeout(20000);
    const { path, args } = sleeper();
    args[1] = `echo ready ${process.platform === "win32" ? "&" : ";"} ${args[1]}`;
    const svn = new Svn({ svnPath: path, version: "1.9" });
    const controller = new AbortController();
    const { signal } = controller;
    const chunks: Buffer[] = [];
    await assert.rejects(
      svn.execBuffer(process.cwd(), args, {
        signal,
        timeout: 10000,
        onStdout(chunk) {
          chunks.push(chunk);
          controller.abort();
        }
      }),
      { svnErrorCode: svnErrorCodes.Cancelled }
    );
    assert.match(Buffer.concat(chunks).toString(), /ready/);
    assert.strictEqual(getEventListeners(signal, "abort").length, 0);
  });

  for (const method of ["exec", "execBuffer"] as const) {
    test(`${method}：流式回调同步抛错时原样拒绝，终止进程并清理取消监听`, async function () {
      this.timeout(20000);
      const { path, args } = sleeper();
      args[1] = `echo ready ${process.platform === "win32" ? "&" : ";"} ${args[1]}`;
      const svn = new Svn({ svnPath: path, version: "1.9" });
      const controller = new AbortController();
      const { signal } = controller;
      const failure = new Error("stream consumer failed");
      let calls = 0;
      const started = Date.now();
      await assert.rejects(
        svn[method](process.cwd(), args, {
          signal,
          timeout: 10000,
          onStdout() {
            calls++;
            throw failure;
          }
        }),
        (error: unknown) => error === failure
      );
      assert.ok(calls >= 1);
      assert.ok(
        Date.now() - started < 15000,
        "抛出回调异常后应终止进程而不是等待其自然结束"
      );
      assert.strictEqual(getEventListeners(signal, "abort").length, 0);
    });
  }

  test("killProcess：taskkill 非零或启动失败时仍尝试 child.kill", () => {
    let spawnCalls = 0;
    let killCalls = 0;
    const child = {
      pid: 42420,
      exitCode: null as number | null,
      signalCode: null as string | null,
      kill() {
        killCalls++;
        return true;
      }
    };
    const spawn = (status: number | null) => {
      spawnCalls++;
      return { status };
    };
    killProcess(child as any, "win32", () => spawn(1));
    assert.strictEqual(spawnCalls, 1);
    assert.strictEqual(killCalls, 1);

    killProcess(child as any, "win32", () => {
      spawnCalls++;
      throw new Error("taskkill missing");
    });
    assert.strictEqual(spawnCalls, 2);
    assert.strictEqual(killCalls, 2);

    killProcess(child as any, "win32", () => spawn(0));
    assert.strictEqual(spawnCalls, 3);
    assert.strictEqual(killCalls, 2);

    child.exitCode = 0;
    killProcess(child as any, "win32", () => spawn(0));
    assert.strictEqual(spawnCalls, 3);
    assert.strictEqual(killCalls, 2);

    // 无效或根进程 PID 直接忽略。
    killProcess({ ...child, pid: 1, exitCode: null } as any, "win32", () =>
      spawn(0)
    );
    killProcess(
      { ...child, pid: undefined, exitCode: null } as any,
      "win32",
      () => spawn(0)
    );
    assert.strictEqual(spawnCalls, 3);
    assert.strictEqual(killCalls, 2);
  });

  test("killProcess：POSIX 使用负 PID 进程组，忽略无效 PID 且吞掉终止异常", () => {
    const calls: Array<[number, string]> = [];
    const child = {
      pid: 54321,
      exitCode: null,
      signalCode: null,
      kill() {
        throw new Error("POSIX 不应只杀外层进程");
      }
    };
    killProcess(
      child as any,
      "linux",
      () => {
        throw new Error("POSIX 不应调用 taskkill");
      },
      (pid, signal) => calls.push([pid, signal])
    );
    assert.deepStrictEqual(calls, [[-54321, "SIGKILL"]]);

    killProcess(
      child as any,
      "linux",
      () => ({ status: 0 }),
      () => {
        throw new Error("进程组已退出");
      }
    );
    assert.deepStrictEqual(calls, [[-54321, "SIGKILL"]]);

    killProcess(
      { ...child, pid: 0 } as any,
      "linux",
      () => ({ status: 0 }),
      (pid, signal) => calls.push([pid, signal])
    );
    assert.strictEqual(calls.length, 1);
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
