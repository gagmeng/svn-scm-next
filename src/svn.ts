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
  /** Not an SVN error: the client process was killed after `options.timeout`. */
  TimedOut: "ETIMEDOUT"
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
        svnErrorCode: "NotASvnRepository"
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
    if (signal) {
      const abort = () => process.kill();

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
    // stops working until the window is reloaded. Killing the process makes
    // the operation finish with an error instead.
    //
    // No default: `checkout`, `update`, `commit` and a wide `svn log` are
    // legitimately slow, and killing them mid-flight would leave a half-done
    // working copy or a locked one. Callers that must not hang (background
    // status scans) pass an explicit `options.timeout`.
    let timedOut = false;
    const timeoutMs = options.timeout ?? 0;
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

    const [exitCode, stdout, stderr] = await Promise.all<any>([
      new Promise<number>((resolve, reject) => {
        once(process, "error", reject);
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
      new Promise<string>(resolve => {
        const buffers: Buffer[] = [];
        on(process.stderr as Readable, "data", (b: Buffer) => buffers.push(b));
        once(process.stderr as Readable, "close", () =>
          resolve(Buffer.concat(buffers).toString())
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
    // promise pending forever and keep the corresponding operation counted, so
    // the caller can bound it. Off by default for the slow commands.
    let timedOut = false;
    const timeoutMs = options.timeout ?? 0;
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

    const [exitCode, stdout, stderr] = await Promise.all<any>([
      new Promise<number>((resolve, reject) => {
        once(process, "error", reject);
        once(process, "exit", resolve);
      }),
      new Promise<Buffer>(resolve => {
        const buffers: Buffer[] = [];
        on(process.stdout as Readable, "data", (b: Buffer) => buffers.push(b));
        once(process.stdout as Readable, "close", () =>
          resolve(Buffer.concat(buffers))
        );
      }),
      new Promise<string>(resolve => {
        const buffers: Buffer[] = [];
        on(process.stderr as Readable, "data", (b: Buffer) => buffers.push(b));
        once(process.stderr as Readable, "close", () =>
          resolve(Buffer.concat(buffers).toString())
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
