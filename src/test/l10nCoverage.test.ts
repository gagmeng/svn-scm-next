import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";

/**
 * Guards the Chinese UI: every string shown to the user must go through
 * `l10n.t()` and have a translated entry in the bundle.
 *
 * The check is static (source text + bundle JSON) rather than runtime: the test
 * host runs under an English locale, where a missing translation silently falls
 * back to the English source and nothing looks wrong.
 */

function walk(dir: string, out: string[] = []): string[] {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      walk(full, out);
    } else if (full.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

function repoRoot(): string {
  // Compiled tests live in `out/test`, sources in `src`.
  return path.resolve(__dirname, "..", "..");
}

function sourceFiles(): string[] {
  const root = repoRoot();
  return walk(path.join(root, "src")).filter(
    file => !file.includes(`${path.sep}test${path.sep}`)
  );
}

function readBundle(name: string): Record<string, string> {
  const file = path.join(repoRoot(), "l10n", name);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** The literal first argument of every `l10n.t(...)` call in a source file. */
function localizedStrings(source: string): string[] {
  const found: string[] = [];
  const call = /l10n\.t\(\s*([`'"])((?:\\.|(?!\1)[\s\S])*?)\1/g;
  let match: RegExpExecArray | null;
  while ((match = call.exec(source))) {
    // A template literal with `${...}` is built at runtime; the key would be
    // the whole template, which is never how the bundle is keyed.
    if (match[1] === "`" && match[2].includes("${")) {
      continue;
    }
    found.push(match[2]);
  }
  return found;
}

function unescape(text: string): string {
  return text
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

suite("Localization coverage", () => {
  test("every l10n.t() string exists in both bundles", () => {
    const en = readBundle("bundle.l10n.json");
    const zh = readBundle("bundle.l10n.zh-cn.json");
    const missingEn = new Set<string>();
    const missingZh = new Set<string>();

    for (const file of sourceFiles()) {
      const source = fs.readFileSync(file, "utf8");
      for (const raw of localizedStrings(source)) {
        const key = unescape(raw);
        if (!(key in en)) {
          missingEn.add(`${path.basename(file)}: ${key}`);
        }
        if (!(key in zh)) {
          missingZh.add(`${path.basename(file)}: ${key}`);
        }
      }
    }

    assert.deepStrictEqual(
      [...missingEn],
      [],
      "strings without an English bundle entry"
    );
    assert.deepStrictEqual(
      [...missingZh],
      [],
      "strings without a Chinese bundle entry"
    );
  });

  test("the two bundles hold the same keys", () => {
    const en = Object.keys(readBundle("bundle.l10n.json")).sort();
    const zh = Object.keys(readBundle("bundle.l10n.zh-cn.json")).sort();
    assert.deepStrictEqual(zh, en);
  });

  test("the Chinese bundle actually translates its entries", () => {
    // A copied English value is the usual way a translation gets lost while
    // both bundles still "have the key". Identifiers and placeholders are
    // legitimately identical, Chinese text is not.
    const zh = readBundle("bundle.l10n.zh-cn.json");
    const identical = Object.entries(zh)
      .filter(([, value]) => typeof value !== "string")
      .map(([key]) => key);
    assert.deepStrictEqual(identical, [], "non-string translations");

    const untranslated = Object.entries(zh)
      .filter(
        ([key, value]) =>
          value === key && /[A-Za-z]{4,}/.test(key) && /[a-z]{4,}/.test(key)
      )
      .map(([key]) => key);
    assert.deepStrictEqual(untranslated, [], "entries left in English");
  });

  test("user-facing dialogs do not use bare string literals", () => {
    const literal =
      /window\.show(?:Error|Warning|Information)Message\(\s*[`'"](?!\s*l10n)/g;
    const offenders: string[] = [];

    for (const file of sourceFiles()) {
      const source = fs.readFileSync(file, "utf8");
      literal.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = literal.exec(source))) {
        const line = source.slice(0, match.index).split("\n").length;
        offenders.push(`${path.basename(file)}:${line}`);
      }
    }

    assert.deepStrictEqual(
      offenders,
      [],
      "user-visible messages must be localized"
    );
  });
});
