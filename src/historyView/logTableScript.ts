import * as fs from "fs";
import * as path from "path";

/**
 * The log table's page script, read from `media/log-table.js`.
 *
 * It used to sit inside `logTableHtml.ts` as a ~1000-line template literal:
 * every brace of the UI code had to be read as a string, no editor could
 * check it, and no linter saw it. It is now an ordinary JavaScript file under
 * `media/`, the folder webviews normally load assets from.
 *
 * The text is inlined into the page rather than referenced by URL so the
 * document keeps a single `script-src 'nonce-…'` policy and works in the test
 * host, where a webview resource URI cannot be fetched by jsdom. The file is
 * read once per session and cached.
 */

/** The marker the file carries where the localized strings belong. */
const STRINGS_PLACEHOLDER = "__SVN_LOG_TABLE_STRINGS__";

let cachedScript: string | undefined;

/**
 * `__dirname` differs between the two ways this module is loaded: `tsc` keeps
 * the source layout (`out/historyView`), while the webpack bundle puts
 * everything in `out/`. Walking up until `media/log-table.js` is found covers
 * both without a build-time constant.
 */
function findScriptFile(): string {
  let dir = __dirname;

  for (let depth = 0; depth < 6; depth++) {
    const candidate = path.join(dir, "media", "log-table.js");

    if (fs.existsSync(candidate)) {
      return candidate;
    }

    const parent = path.dirname(dir);

    if (parent === dir) {
      break;
    }

    dir = parent;
  }

  throw new Error(
    "SVN: media/log-table.js is missing from the extension; the log table cannot be shown."
  );
}

function readScript(): string {
  if (cachedScript === undefined) {
    const script = fs.readFileSync(findScriptFile(), "utf8");

    if (!script.includes(STRINGS_PLACEHOLDER)) {
      throw new Error(
        "SVN: media/log-table.js has no strings placeholder; the log table would render without labels."
      );
    }

    cachedScript = script;
  }

  return cachedScript;
}

/**
 * The page script as the renderer needs it.
 *
 * `stringsJson` is already `toScriptJson`-escaped by the caller — it goes into
 * the page verbatim, so it must not be interpolated twice.
 */
export function logTableScript(stringsJson: string): string {
  return readScript().split(STRINGS_PLACEHOLDER).join(stringsJson);
}

/** Where the script is read from; exposed so a test can assert it exists. */
export function logTableScriptPath(): string {
  return findScriptFile();
}
