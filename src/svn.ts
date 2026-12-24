import * as cp from "child_process";
import { EventEmitter } from "events";
import * as proc from "process";
import { Readable } from "stream";
import {
  ConstructorPolicy,
  ICpOptions,
  IExecutionResult,
  ISvnOptions
} from "./common/types";
import * as encodeUtil from "./encoding";
import { configuration } from "./helpers/configuration";
import { resolveSvnTimeout } from "./helpers/timeouts";
import { parseInfoXml } from "./parser/infoParser";
import SvnError from "./svnError";
import { Repository } from "./svnRepository";
import { dispose, IDisposable, toDisposable } from "./util";
import { iconv } from "./vscodeModules";

export const svnErrorCodes: { [key: string]: string } = {
  AuthorizationFailed: "E170001",
  RepositoryIsLocked: "E155004",
  NotASvnRepository: "E155007",
  NotShareCommonAncestry: "E195012",
  WorkingCopyIsTooOld: "E155036",
  /** `svn commit` failed because the working copy is not up to date. */
  OutOfDate: "E155011",
  /** SVN 1.9+: the file being committed is out of date. */
  OutOfDateFile: "E160028",
  /** Older SVN: the item being committed is out of date. */
  OutOfDateItem: "E170004",
  /** Not an SVN error: the client process was killed after `options.timeout`. */
  TimedOut: "ETIMEDOUT",
  /** Not an SVN error: the caller aborted through `options.signal`. */
  Cancelled: "ECANCELLED"
};

function getSvnErrorCode(stderr: string): string | undefined {
  for (const name in svnErrorCodes) {
    if (svnErrorCodes.hasOwnProperty(name)) {
      const code = svnErrorCodes[name];
      const regex = new RegExp(`svn: ${code}`);
      if (regex.test(stderr)) {
        return code;
      }
    }
  }

  if (/No more credentials or we tried too many times/.test(stderr)) {
    return svnErrorCodes.AuthorizationFailed;
  }

  return void 0;
}

/**
 * Kill a spawned svn process. On Windows `ChildProcess.kill()` does not always
 * terminate the whole tree and a stuck svn.exe may survive it, so fall back to
 * `taskkill /T /F`, which also kills children.
 */
function killProcess(child: cp.ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }

  try {
    if (process.platform === "win32") {
      cp.spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true
      });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    // The process may already be gone; nothing left to do.
  }
}

export function cpErrorHandler(
  cb: (reason?: any) => void
): (reason?: any) => void {
  return err => {
    if (/ENOENT/.test(err.message)) {
      err = new SvnError({
        error: err,
        message: "Failed to execute svn (ENOENT)",
        svnErrorCode: svnErrorCodes.NotASvnRepository
      });
    }

    cb(err);
  };
}

export interface BufferResult {
  exitCode: number;
  stdout: Buffer;
  stderr: string;
}

export class Svn {
  public version: string;

  private _svnPath: string;
  private lastCwd: string = "";

  /** Get the resolved SVN executable path */
  get svnPath(): string {
    return this._svnPath;
  }

  private _onOutput = new EventEmitter();
  get onOutput(): EventEmitter {
    return this._onOutput;
  }

  constructor(options: ISvnOptions) {
    this._svnPath = options.svnPath;
    this.version = options.version;
  }

  public logOutput(output: string): void {
    this._onOutput.emit("log", output);
  }

  public async exec(
    cwd: string,
    args: any[],
    options: ICpOptions = {}
  ): Promise<IExecutionResult> {
    if (cwd) {
      this.lastCwd = cwd;
      options.cwd = cwd;
    }

    if (options.log !== false) {
      const argsOut = args.map(arg => (/ |^$/.test(arg) ? `'${arg}'` : arg));
      this.logOutput(
        `[${this.lastCwd.split(/[\\\/]+/).pop()}]$ svn ${argsOut.join(" ")}\n`
      );
    }

    // Capture command name before adding credentials to args
    const svnCommand = args[0];

    if (options.username) {
      args.push("--username", options.username);
    }
    if (options.password) {
      args.push("--password", options.password);
    }

    if (options.username || options.password) {
      // Configuration format: FILE:SECTION:OPTION=[VALUE]
      // Disable password store
      args.push("--config-option", "config:auth:password-stores=");
      // Disable store auth credentials
      args.push("--config-option", "servers:global:store-auth-creds=no");
    }

    // Force non interactive environment
    args.push("--non-interactive");

    let encoding: string | undefined | null = options.encoding;
    delete options.encoding;

    // SVN with '--xml' always return 'UTF-8', and jschardet detects this encoding: 'TIS-620'
    if (args.includes("--xml")) {
      encoding = "utf8";
    }

    const defaults: cp.SpawnOptions = {
      env: proc.env
    };
    if (cwd) {
      defaults.cwd = cwd;
    }

    defaults.env = Object.assign({}, proc.env, options.env || {}, {
      LC_ALL: "en_US.UTF-8",
      LANG: "en_US.UTF-8"
    });

    const process = cp.spawn(this._svnPath, args, defaults);

    const disposables: IDisposable[] = [];

    const once = (
      ee: NodeJS.EventEmitter,
      name: string,
      fn: (...args: any[]) => void
    ) => {
      ee.once(name, fn);
      disposables.push(toDisposable(() => ee.removeListener(name, fn)));
    };

    const on = (
      ee: NodeJS.EventEmitter,
      name: string,
      fn: (...args: any[]) => void
    ) => {
      ee.on(name, fn);
      disposables.push(toDisposable(() => ee.removeListener(name, fn)));
    };

    const signal = options.signal;
    // 记录“是我们杀的”：进程被杀后 `signal.aborted` 通常仍为真，但监听器
    // 在 await 结束后就被 dispose 了，先落一个局部标志，让下面的结果判断
    // 不依赖调用时序。
    let cancelled = false;
    if (signal) {
      const abort = () => {
        cancelled = true;
        // 与超时同一条路：Windows 上 `cmd /c` 直接 kill 只杀掉外层，
        // 真正的 svn 子进程会留下来继续占着工作副本的锁。
        killProcess(process);
      };

      if (signal.aborted) {
        abort();
      } else {
        signal.addEventListener("abort", abort, { once: true });
        disposables.push(
          toDisposable(() => signal.removeEventListener("abort", abort))
        );
      }
    }

    // A hung svn process (a Windows working copy lock held by another tool, or
    // a `--show-updates` call to an unreachable server) would otherwise keep
    // its promise pending forever. Every operation that awaits it then never
    // ends, `operations.isIdle()` stays false and automatic refresh silently
    // stops working until the window is reloaded. Kill it after the
    // configurable budget (local / network / status categories); an explicit
    // `options.timeout` still wins, and `0` disables the timeout.
    let timedOut = false;
    const timeoutMs = options.timeout ?? resolveSvnTimeout(args);
    const timeoutHandle =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcess(process);
          }, timeoutMs)
        : undefined;
    const clearTimeoutHandle = () => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    };
    disposables.push(toDisposable(clearTimeoutHandle));

    // When the process is killed because we aborted, the `error` event can win
    // the race against `exit`; let `exit` resolve in that case so the abort
    // path below decides the outcome instead of an unrelated spawn error.
    const aborted = () => cancelled || signal?.aborted === true;

    const [exitCode, stdout, stderrBuf] = await Promise.all<any>([
      new Promise<number>((resolve, reject) => {
        once(process, "error", (error: Error) => {
          if (aborted()) {
            resolve(-1);
          } else {
            reject(error);
          }
        });
        once(process, "exit", resolve);
      }),
      new Promise<Buffer>(resolve => {
        const buffers: Buffer[] = [];
        const onStdout = options.onStdout;
        on(process.stdout as Readable, "data", (b: Buffer) => {
          buffers.push(b);
          if (onStdout) {
            onStdout(b);
          }
        });
        once(process.stdout as Readable, "close", () =>
          resolve(Buffer.concat(buffers))
        );
      }),
      // Keep stderr as raw bytes here: it is decoded below with the same
      // encoding as stdout. Decoding early as UTF-8 mangled the localized
      // error messages a GBK-locale svn.exe prints on Chinese Windows.
      new Promise<Buffer>(resolve => {
        const buffers: Buffer[] = [];
        on(process.stderr as Readable, "data", (b: Buffer) => buffers.push(b));
        once(process.stderr as Readable, "close", () =>
          resolve(Buffer.concat(buffers))
        );
      })
    ]);

    clearTimeoutHandle();
    dispose(disposables);

    if (timedOut) {
      throw new SvnError({
        message: `svn ${svnCommand} timed out after ${timeoutMs}ms`,
        svnErrorCode: svnErrorCodes.TimedOut
      });
    }

    // An abort kills the process, so it exits non-zero; without this check the
    // caller would see it as an ordinary SVN failure and show an error for
    // what the user asked for. `signal.aborted` is checked rather than the exit
    // code because svn may also fail on its own at the moment it is killed.
    if (aborted()) {
      throw new SvnError({
        message: `svn ${svnCommand} was cancelled`,
        svnErrorCode: svnErrorCodes.Cancelled,
        svnCommand
      });
    }

    if (!encoding) {
      encoding = encodeUtil.detectEncoding(stdout);
    }

    // if not detected
    if (!encoding) {
      encoding = configuration.get<string>("default.encoding");
    }

    if (!iconv.encodingExists(encoding)) {
      if (encoding) {
        console.warn(`SVN: The encoding "${encoding}" is invalid`);
      }
      encoding = "utf8";
    }

    const decodedStdout = iconv.decode(stdout, encoding);
    // stderr shares the process locale with stdout; decode it the same way.
    // When stdout is empty (a pure error run: auth failure, lock conflict…)
    // there is nothing to detect from, so fall back to detecting stderr
    // itself — otherwise GBK error text on Chinese Windows stays mojibake.
    let stderrEncoding = encoding;
    if (stdout.length === 0 && stderrBuf.length > 0) {
      const detected = encodeUtil.detectEncoding(stderrBuf);
      if (detected && iconv.encodingExists(detected)) {
        stderrEncoding = detected;
      }
    }
    const stderr = iconv.decode(stderrBuf, stderrEncoding);

    if (options.log !== false && stderr.length > 0) {
      const name = this.lastCwd.split(/[\\\/]+/).pop();
      const err = stderr
        .split(/\r?\n/)
        .filter((line: string) => line.trim().length > 0)
        .map((line: string) => `[${name}]$ ${line}`)
        .join("\n");
      if (err) {
        this.logOutput(err + "\n");
      }
    }

    if (exitCode) {
      return Promise.reject<IExecutionResult>(
        new SvnError({
          message: "Failed to execute svn",
          stdout: decodedStdout,
          stderr,
          stderrFormated: stderr.replace(/^svn: E\d+: +/gm, ""),
          exitCode,
          svnErrorCode: getSvnErrorCode(stderr),
          svnCommand
        })
      );
    }

    return { exitCode, stdout: decodedStdout, stderr };
  }

  public async execBuffer(
    cwd: string,
    args: any[],
    options: ICpOptions = {}
  ): Promise<BufferResult> {
    if (cwd) {
      this.lastCwd = cwd;
      options.cwd = cwd;
    }

    if (options.log !== false) {
      const argsOut = args.map(arg => (/ |^$/.test(arg) ? `'${arg}'` : arg));
      this.logOutput(
        `[${this.lastCwd.split(/[\\\/]+/).pop()}]$ svn ${argsOut.join(" ")}\n`
      );
    }

    if (options.username) {
      args.push("--username", options.username);
    }
    if (options.password) {
      args.push("--password", options.password);
    }

    if (options.username || options.password) {
      // Configuration format: FILE:SECTION:OPTION=[VALUE]
      // Disable password store
      args.push("--config-option", "config:auth:password-stores=");
      // Disable store auth credentials
      args.push("--config-option", "servers:global:store-auth-creds=no");
    }

    // Force non interactive environment
    args.push("--non-interactive");

    const defaults: cp.SpawnOptions = {
      env: proc.env
    };
    if (cwd) {
      defaults.cwd = cwd;
    }

    defaults.env = Object.assign({}, proc.env, options.env || {}, {
      LC_ALL: "en_US.UTF-8",
      LANG: "en_US.UTF-8"
    });

    const process = cp.spawn(this.svnPath, args, defaults);

    const disposables: IDisposable[] = [];

    // Same rationale as `exec`: a hung `svn cat` or `svn diff` would leave the
    // promise pending forever and keep the corresponding operation counted.
    // Uses the same configurable timeout categories, with an explicit
    // `options.timeout` taking precedence.
    let timedOut = false;
    const timeoutMs = options.timeout ?? resolveSvnTimeout(args);
    const timeoutHandle =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcess(process);
          }, timeoutMs)
        : undefined;
    const clearTimeoutHandle = () => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    };
    disposables.push(toDisposable(clearTimeoutHandle));

    const once = (
      ee: NodeJS.EventEmitter,
      name: string,
      fn: (...args: any[]) => void
    ) => {
      ee.once(name, fn);
      disposables.push(toDisposable(() => ee.removeListener(name, fn)));
    };

    const on = (
      ee: NodeJS.EventEmitter,
      name: string,
      fn: (...args: any[]) => void
    ) => {
      ee.on(name, fn);
      disposables.push(toDisposable(() => ee.removeListener(name, fn)));
    };

    // Same cancellation contract as `exec`: aborting kills the process tree
    // and the caller sees `ECANCELLED` instead of a generic failure.
    const signal = options.signal;
    let cancelled = false;
    if (signal) {
      const abort = () => {
        cancelled = true;
        killProcess(process);
      };

      if (signal.aborted) {
        abort();
      } else {
        signal.addEventListener("abort", abort, { once: true });
        disposables.push(
          toDisposable(() => signal.removeEventListener("abort", abort))
        );
      }
    }
    const aborted = () => cancelled || signal?.aborted === true;

    const [exitCode, stdout, stderrBuf] = await Promise.all<any>([
      new Promise<number>((resolve, reject) => {
        once(process, "error", (error: Error) => {
          if (aborted()) {
            resolve(-1);
          } else {
            reject(error);
          }
        });
        once(process, "exit", resolve);
      }),
      new Promise<Buffer>(resolve => {
        const buffers: Buffer[] = [];
        on(process.stdout as Readable, "data", (b: Buffer) => buffers.push(b));
        once(process.stdout as Readable, "close", () =>
          resolve(Buffer.concat(buffers))
        );
      }),
      new Promise<Buffer>(resolve => {
        const buffers: Buffer[] = [];
        on(process.stderr as Readable, "data", (b: Buffer) => buffers.push(b));
        once(process.stderr as Readable, "close", () =>
          resolve(Buffer.concat(buffers))
        );
      })
    ]);

    clearTimeoutHandle();
    dispose(disposables);

    if (timedOut) {
      throw new SvnError({
        message: `svn ${args[0]} timed out after ${timeoutMs}ms`,
        svnErrorCode: svnErrorCodes.TimedOut
      });
    }

    if (aborted()) {
      throw new SvnError({
        message: `svn ${args[0]} was cancelled`,
        svnErrorCode: svnErrorCodes.Cancelled,
        svnCommand: args[0]
      });
    }

    // stderr is text in the process locale even though stdout stays raw here.
    let stderrEncoding = encodeUtil.detectEncoding(stderrBuf) || "utf8";
    if (!iconv.encodingExists(stderrEncoding)) {
      stderrEncoding = "utf8";
    }
    const stderr = iconv.decode(stderrBuf, stderrEncoding);

    if (options.log !== false && stderr.length > 0) {
      const name = this.lastCwd.split(/[\\\/]+/).pop();
      const err = stderr
        .split(/\r?\n/)
        .filter((line: string) => line.trim().length > 0)
        .map((line: string) => `[${name}]$ ${line}`)
        .join("\n");
      if (err) {
        this.logOutput(err + "\n");
      }
    }

    return { exitCode, stdout, stderr };
  }

  public async getRepositoryRoot(path: string) {
    try {
      const result = await this.exec(path, ["info", "--xml"]);

      const info = await parseInfoXml(result.stdout);

      if (info && info.wcInfo && info.wcInfo.wcrootAbspath) {
        return info.wcInfo.wcrootAbspath;
      }

      // SVN 1.6 not has "wcroot-abspath"
      return path;
    } catch (error) {
      if (error instanceof SvnError) {
        throw error;
      }
      console.error(error);
      throw new Error("Unable to find repository root path");
    }
  }

  public async open(
    repositoryRoot: string,
    workspaceRoot: string
  ): Promise<Repository> {
    return new Repository(
      this,
      repositoryRoot,
      workspaceRoot,
      ConstructorPolicy.Async
    );
  }
}
