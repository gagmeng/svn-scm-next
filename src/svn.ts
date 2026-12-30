import * as cp from "child_process";
import { EventEmitter, once } from "events";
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

/** 只处理 runCommand 启动的进程。POSIX 子进程独占进程组，不能只杀等待中的外层 shell。 */
export function killProcess(
  child: cp.ChildProcess,
  platform: NodeJS.Platform = process.platform,
  spawn: (
    command: string,
    args: string[],
    options: cp.SpawnSyncOptions
  ) => { status: number | null } = cp.spawnSync,
  killGroup: (pid: number, signal: NodeJS.Signals) => unknown = (pid, signal) =>
    process.kill(pid, signal)
): void {
  const pid = child.pid;
  if (!pid || pid <= 1) return;
  if (platform !== "win32") {
    try {
      killGroup(-pid, "SIGKILL");
    } catch {
      // 进程组可能恰好已退出。
    }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  let taskkillOk = false;
  try {
    const result = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true
    });
    taskkillOk = result.status === 0;
  } catch {
    // 找不到或无法启动 taskkill 时仍尝试终止直接子进程。
  }
  if (!taskkillOk) {
    try {
      child.kill();
    } catch {
      // 进程可能恰好已退出。
    }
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

  private async runCommand(
    cwd: string,
    command: string[],
    options: ICpOptions
  ) {
    if (cwd) {
      this.lastCwd = cwd;
    }

    if (options.log !== false) {
      const argsOut = command.map(arg => (/ |^$/.test(arg) ? `'${arg}'` : arg));
      this.logOutput(
        `[${this.lastCwd.split(/[\\\/]+/).pop()}]$ svn ${argsOut.join(" ")}\n`
      );
    }

    // 不修改调用方的参数，重试时不能重复追加选项。
    const args = [...command];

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

    const svnCommand = command[0];
    const { signal, onStdout } = options;
    const cancelled = () =>
      new SvnError({
        message: `svn ${svnCommand} was cancelled`,
        svnErrorCode: svnErrorCodes.Cancelled,
        svnCommand
      });
    if (signal?.aborted) throw cancelled();

    const timeoutMs = options.timeout ?? resolveSvnTimeout(args);
    const child = cp.spawn(this.svnPath, args, {
      cwd: cwd || undefined,
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        ...options.env,
        LC_ALL: "en_US.UTF-8",
        LANG: "en_US.UTF-8"
      }
    });
    let interruption: SvnError | undefined;
    let callbackFailed = false;
    let callbackError: unknown;
    let callbackRetry: NodeJS.Timeout | undefined;
    const stop = (reason: SvnError) => {
      if (interruption) return;
      if (callbackFailed) {
        // 保留回调抛出的原始错误：再次终止即可，不覆盖原因。
        killProcess(child);
        return;
      }
      interruption = reason;
      killProcess(child);
    };
    const abort = () => stop(cancelled());
    const timer =
      timeoutMs > 0
        ? setTimeout(
            () =>
              stop(
                new SvnError({
                  message: `svn ${svnCommand} timed out after ${timeoutMs}ms`,
                  svnErrorCode: svnErrorCodes.TimedOut,
                  svnCommand
                })
              ),
            timeoutMs
          )
        : undefined;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const readOut = (chunk: Buffer) => {
      stdout.push(chunk);
      if (callbackFailed) return;
      try {
        onStdout?.(chunk);
      } catch (error) {
        // 回调在 data 事件中同步抛错不能变成未捕获异常；终止进程并保留最先的失败原因。
        if (interruption) return;
        callbackFailed = true;
        callbackError = error;
        killProcess(child);
        callbackRetry = setTimeout(() => {
          if (child.exitCode === null) killProcess(child);
        }, 2000);
        callbackRetry.unref?.();
      }
    };
    const readErr = (chunk: Buffer) => stderr.push(chunk);
    child.stdout.on("data", readOut);
    child.stderr.on("data", readErr);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      // close 在两条输出流关闭后才触发；启动失败时 once 会以原始错误拒绝。
      const [exitCode] = await once(child, "close");
      if (interruption) throw interruption;
      if (callbackFailed) throw callbackError;
      return {
        exitCode: exitCode ?? -1,
        stdout: Buffer.concat(stdout),
        stderrBuf: Buffer.concat(stderr)
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (callbackRetry) clearTimeout(callbackRetry);
      signal?.removeEventListener("abort", abort);
      child.stdout.off("data", readOut);
      child.stderr.off("data", readErr);
    }
  }

  public async exec(
    cwd: string,
    args: any[],
    options: ICpOptions = {}
  ): Promise<IExecutionResult> {
    const svnCommand = args[0];
    const { exitCode, stdout, stderrBuf } = await this.runCommand(
      cwd,
      args,
      options
    );
    let encoding: string | undefined | null = options.encoding;

    // SVN with '--xml' always return 'UTF-8', and jschardet detects this encoding: 'TIS-620'
    if (args.includes("--xml")) {
      encoding = "utf8";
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
    const { exitCode, stdout, stderrBuf } = await this.runCommand(
      cwd,
      args,
      options
    );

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
