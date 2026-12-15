import { Minimatch, type MinimatchOptions } from "minimatch";

/**
 * Compiled patterns, keyed by the pattern plus the options that affect it.
 *
 * `minimatch()` builds a `Minimatch` — parsing the glob into a regular
 * expression — on every call. A status refresh tests each of the working
 * copy's files against the same handful of configured patterns, so the same
 * globs were reparsed thousands of times per scan: on 5 500 paths that was
 * 287 ms of pure compilation against 35 ms with the parse cached.
 */
const compiledPatterns = new Map<string, Minimatch>();

// Patterns come from configuration, so the set is small; the bound only keeps
// a pathological config from growing it without end.
const MAX_COMPILED_PATTERNS = 256;

function compiledMinimatch(pattern: string, opts: MinimatchOptions): Minimatch {
  let key = pattern;

  for (const name of Object.keys(opts).sort()) {
    const value = (opts as Record<string, unknown>)[name];

    // Only the scalar flags the extension passes (`dot`, `matchBase`, …) can
    // be part of a stable key; anything else is compiled per call rather than
    // risk reusing a matcher built from different options.
    if (
      typeof value !== "boolean" &&
      typeof value !== "number" &&
      typeof value !== "string"
    ) {
      return new Minimatch(pattern, opts);
    }

    key += `\u0000${name}=${String(value)}`;
  }

  const cached = compiledPatterns.get(key);

  if (cached) {
    return cached;
  }

  if (compiledPatterns.size >= MAX_COMPILED_PATTERNS) {
    compiledPatterns.clear();
  }

  const matcher = new Minimatch(pattern, opts);
  compiledPatterns.set(key, matcher);

  return matcher;
}

export function matchAll(
  path: string,
  patterns: string[],
  opts: MinimatchOptions = {}
): boolean {
  let match = false;

  for (const pattern of patterns) {
    const isExclusion = pattern[0] === "!";

    // If we've got a match, only re-test for exclusions.
    // if we don't have a match, only re-test for inclusions.
    if (match !== isExclusion) {
      continue;
    }

    match = compiledMinimatch(pattern, opts).match(path);
  }

  return match;
}

export function match(pattern: string) {
  return new Minimatch(pattern);
}
