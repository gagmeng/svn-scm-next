import * as path from "path";
import { runTests } from "@vscode/test-electron";

/**
 * Oldest host the suites can run on. The jsdom chain used by the log-table
 * tests (html-encoding-sniffer → @exodus/bytes) is ESM-only, so the host's
 * embedded Node must support require(ESM) — that arrived with VS Code 1.120.
 * An older explicit CODE_VERSION fails fast here instead of dying with an
 * opaque loader error deep inside the first test file.
 */
const MIN_HOST_VERSION = "1.120.0";

function parseVersion(v: string): number[] {
  return v.split(".").map(part => parseInt(part, 10) || 0);
}

async function main() {
  const extensionDevelopmentPath = path.resolve(__dirname, "../../");
  const extensionTestsPath = path.resolve(__dirname, "../../out/test");

  // The extension gates its test-only commands behind SVN_TEST; the test
  // host inherits this process's environment.
  process.env.SVN_TEST = "1";

  const requested = process.env.CODE_VERSION;
  if (requested && requested !== "stable" && requested !== "insiders") {
    const req = parseVersion(requested);
    const min = parseVersion(MIN_HOST_VERSION);
    const tooOld =
      req[0] < min[0] ||
      (req[0] === min[0] && req[1] < min[1]) ||
      (req[0] === min[0] && req[1] === min[1] && req[2] < min[2]);
    if (tooOld) {
      console.error(
        `CODE_VERSION=${requested} is older than the minimum test host ${MIN_HOST_VERSION} ` +
          "(the jsdom chain in the log-table tests needs require(ESM))"
      );
      process.exit(1);
    }
  }

  try {
    await runTests({
      version: process.env.CODE_VERSION ?? MIN_HOST_VERSION,
      extensionDevelopmentPath,
      extensionTestsPath
    });
  } catch (err: unknown) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error(`Failed to run tests: ${error}\n${error.stack}`);
    process.exit(1);
  }
}

main();
