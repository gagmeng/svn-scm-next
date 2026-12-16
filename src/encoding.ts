import { Uri, workspace } from "vscode";
import { iconv, jschardet } from "./vscodeModules";
import * as chardet from "chardet";
import { configuration } from "./helpers/configuration";

/**
 * Tune jschardet's detection thresholds for working-copy content.
 *
 * jschardet is a singleton shared by every importer, so these mutations are
 * global; keeping them inside one explicitly named function documents that
 * they are deliberate configuration, not accidental side effects, and gives
 * a single place to adjust when jschardet's internals change (the model
 * fields below are not part of its public API — a major upgrade can rename
 * or drop them, which is why each write is guarded).
 *
 * - `MINIMUM_THRESHOLD` 0.2 (upstream default 0.2 in chardet, but jschardet
 *   resets it per version): the confidence floor below which a guess is
 *   reported as "unknown". The callers additionally require >= 0.8, so this
 *   only affects jschardet's internal early-exit behaviour.
 * - `MacCyrillicModel.mTypicalPositiveRatio` +0.001: a tie-break nudge
 *   inherited from the original svn-scm. Short Cyrillic samples score almost
 *   identically across the Cyrillic models; without the nudge MacCyrillic
 *   loses ties it should win and the same bytes flip encoding between runs.
 */
function configureJschardet(): void {
  if (!jschardet.Constants) {
    return;
  }
  jschardet.Constants.MINIMUM_THRESHOLD = 0.2;
  const macModel = jschardet.MacCyrillicModel;
  if (macModel && typeof macModel.mTypicalPositiveRatio === "number") {
    macModel.mTypicalPositiveRatio += 0.001;
  }
}

configureJschardet();

/**
 * The encodings tried, in order, when content is not valid UTF-8.
 *
 * `gb18030` is a superset of GBK/GB2312 and decodes every byte sequence they
 * can, so one entry covers the mainland-Chinese encodings. The others are the
 * remaining CJK families SVN working copies actually carry.
 */
const CJK_CANDIDATES = ["gb18030", "big5", "shiftjis", "euckr"] as const;

type CjkCandidate = (typeof CJK_CANDIDATES)[number];

/** How a candidate encoding's decoding of the bytes looks. */
interface IDecodeQuality {
  /** U+FFFD count: byte sequences the candidate could not decode at all. */
  readonly invalid: number;
  /** CJK characters produced. */
  readonly cjk: number;
  /** The longest unbroken run of CJK characters. */
  readonly longestRun: number;
  /** Hiragana/katakana produced (meaningful only for shiftjis). */
  readonly kana: number;
  /** Hangul syllables produced (meaningful only for euckr). */
  readonly hangul: number;
}

function isHanCharacter(cp: number): boolean {
  return (
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Ext A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility
    (cp >= 0x3000 && cp <= 0x303f) || // CJK punctuation
    (cp >= 0xff00 && cp <= 0xffef) // full-width forms
  );
}

function isKanaCharacter(cp: number): boolean {
  return cp >= 0x3040 && cp <= 0x30ff;
}

function isHangulCharacter(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x3130 && cp <= 0x318f) ||
    (cp >= 0xac00 && cp <= 0xd7af)
  );
}

function measureDecoded(text: string): IDecodeQuality {
  let invalid = 0;
  let cjk = 0;
  let longestRun = 0;
  let run = 0;
  let kana = 0;
  let hangul = 0;

  for (const character of text) {
    const cp = character.codePointAt(0) as number;

    if (cp === 0xfffd) {
      invalid++;
      run = 0;
      continue;
    }

    if (isHanCharacter(cp) || isKanaCharacter(cp) || isHangulCharacter(cp)) {
      cjk++;
      run++;
      longestRun = Math.max(longestRun, run);
      if (isKanaCharacter(cp)) {
        kana++;
      } else if (isHangulCharacter(cp)) {
        hangul++;
      }
      continue;
    }

    run = 0;
  }

  return { invalid, cjk, longestRun, kana, hangul };
}

/**
 * True when the bytes are exactly what UTF-8 would encode.
 *
 * This is what lets the detector leave UTF-8 alone: a strict decoder throws on
 * any overlong form, lone continuation byte or truncated sequence, so content
 * that survives it is UTF-8 with certainty (ASCII included). Any other order
 * of checks would misread valid UTF-8 as some legacy encoding, because UTF-8
 * Chinese byte pairs are perfectly decodable as GBK.
 */
function isValidUtf8(buffer: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

/** jschardet's name for an encoding, mapped onto one of `CJK_CANDIDATES`. */
const JSCHARDET_TO_CANDIDATE: { [name: string]: CjkCandidate } = {
  gb2312: "gb18030",
  gbk: "gb18030",
  gb18030: "gb18030",
  big5: "big5",
  big5hkscs: "big5",
  shiftjis: "shiftjis",
  sjis: "shiftjis",
  euckr: "euckr"
};

/**
 * Pick the CJK encoding that decodes a non-UTF-8 buffer most plausibly.
 *
 * `jschardet` alone is not enough: on a short file holding a single Chinese
 * comment it reports `ISO-8859-2` at 0.6 confidence, below any usable
 * threshold, so the caller fell back to UTF-8 and the comment turned into
 * mojibake. Confidence is high only once there are enough multi-byte
 * characters, which is exactly the source file that needs the detection least.
 *
 * So the bytes are decoded with each candidate and the *result* is judged:
 * an encoding that cannot decode them (U+FFFD) is out; one that yields a run
 * of CJK characters is in. Japanese and Korean are held to their own script
 * evidence, because GBK bytes decode as Japanese kana or Hangul fragments
 * often enough that length alone cannot separate them.
 *
 * Returns `undefined` when no candidate looks like CJK text, which leaves the
 * caller on its existing Latin/Cyrillic detection path.
 */
function detectCjkEncoding(buffer: Buffer): string | undefined {
  const sample = buffer.subarray(0, 64 * 1024);
  const detected = jschardet.detect(sample);
  const hint =
    detected?.encoding !== undefined &&
    detected !== null &&
    (detected.confidence ?? 0) >= 0.8
      ? JSCHARDET_TO_CANDIDATE[normaliseEncodingName(detected.encoding)]
      : undefined;

  let best: { encoding: CjkCandidate; score: number } | undefined;

  for (const encoding of CJK_CANDIDATES) {
    let text: string;
    try {
      text = iconv.decode(sample, encoding);
    } catch {
      continue;
    }

    const quality = measureDecoded(text);

    // A candidate that could not decode part of the input is the wrong one.
    if (quality.invalid > 0) {
      continue;
    }

    // A single CJK character is not evidence of anything: any two high bytes
    // can decode to one. Require a short run.
    if (quality.longestRun < 2) {
      continue;
    }

    // Japanese and Korean decode without error under GBK (their bytes fall in
    // its valid lead/trail ranges), so they need their own script to win.
    if (encoding === "shiftjis" && quality.kana < 2) {
      continue;
    }
    if (encoding === "euckr" && quality.hangul < 2) {
      continue;
    }

    // A longer unbroken CJK run is stronger evidence than scattered
    // characters; the count breaks ties between equally long runs.
    let score =
      Math.min(quality.longestRun, 8) * 2 + Math.min(quality.cjk, 16) / 4;
    if (encoding === hint) {
      score += 3;
    }
    // Japanese text read as GBK yields the same run length as its own
    // decoding — kanji are Hans either way — so kana is the only evidence
    // separating the two, and without this the tie went to GBK.
    if (encoding === "shiftjis" && quality.kana >= 2) {
      score += 2;
    }

    if (best === undefined || score > best.score) {
      best = { encoding, score };
    }
  }

  return best?.encoding;
}

function detectEncodingByBOM(buffer: Buffer): string | null {
  if (!buffer || buffer.length < 2) {
    return null;
  }

  const b0 = buffer.readUInt8(0);
  const b1 = buffer.readUInt8(1);

  // UTF-16 BE
  if (b0 === 0xfe && b1 === 0xff) {
    return "utf16be";
  }

  // UTF-16 LE
  if (b0 === 0xff && b1 === 0xfe) {
    return "utf16le";
  }

  if (buffer.length < 3) {
    return null;
  }

  const b2 = buffer.readUInt8(2);

  // UTF-8
  if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) {
    return "utf8";
  }

  return null;
}

const IGNORE_ENCODINGS = ["ascii", "utf-8", "utf-16", "utf-32"];

const JSCHARDET_TO_ICONV_ENCODINGS: { [name: string]: string } = {
  ibm866: "cp866",
  big5: "cp950"
};

function normaliseEncodingName(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

/**
 * The `files.encoding` the user actually configured for `scope`, if any.
 *
 * `get("encoding")` cannot be used for this: the setting has a default
 * (`utf8`), so `get` always returns a string and "the user chose UTF-8" is
 * indistinguishable from "the user chose nothing, UTF-8 is the default". Code
 * that treats the plain `get` as a user choice therefore never runs its
 * detection — which is how a GBK working copy opened as mojibake.
 *
 * Only explicitly stored values count, most specific first: language override,
 * then workspace folder, workspace, and user settings.
 */
export function configuredEncoding(scope?: Uri): string | undefined {
  const configuration = workspace.getConfiguration("files", scope);
  const inspected = configuration.inspect<string>("encoding");

  return (
    inspected?.workspaceLanguageValue ??
    inspected?.workspaceFolderLanguageValue ??
    inspected?.globalLanguageValue ??
    inspected?.workspaceValue ??
    inspected?.workspaceFolderValue ??
    inspected?.globalValue
  );
}

/**
 * Decode a buffer using the same encoding policy as Svn.exec: BOM/CJK
 * detection first, then the configured svn.default.encoding, then UTF-8.
 */
export function decodeText(buffer: Buffer): string {
  let encoding = detectEncoding(buffer);
  if (!encoding) {
    encoding = configuration.get<string>("default.encoding");
  }
  if (!encoding || !iconv.encodingExists(encoding)) {
    encoding = "utf8";
  }
  return iconv.decode(buffer, encoding);
}

/**
 * Progressive decoder for streamed process output whose encoding is not known
 * up front. The encoding is (re-)detected on everything received so far until
 * a concrete non-UTF-8 encoding is recognised, and each call returns the whole
 * text decoded so far — callers replace the document content with it, so a
 * multibyte character split across chunks is never corrupted.
 */
export class StreamingTextDecoder {
  private chunks: Buffer[] = [];

  public write(chunk: Buffer): string {
    this.chunks.push(chunk);
    // Decode the complete buffer received so far: a chunk boundary may split
    // a multibyte character, and an early prefix may be too short for the
    // encoding detector, so each write replaces the previous partial result
    // once more bytes make the answer unambiguous.
    return decodeText(Buffer.concat(this.chunks));
  }
}

export function detectEncoding(buffer: Buffer): string | null {
  const result = detectEncodingByBOM(buffer);

  if (result) {
    return result;
  }

  // Valid UTF-8 is UTF-8. Checking this before any guessing matters more than
  // it looks: GBK decodes most UTF-8 Chinese byte pairs without error, so a
  // guesser consulted first would sometimes "recognise" UTF-8 content as GBK
  // and corrupt it. ASCII passes this check too and needs no further work.
  if (isValidUtf8(buffer)) {
    return null;
  }

  // The CJK path comes before the Latin/statistical one: on the short files
  // where a user most notices mojibake — a source file with one Chinese
  // comment — the statistical detectors are least reliable, while decoding
  // quality still separates a real Chinese reading from a nonsense one.
  const cjk = detectCjkEncoding(buffer);

  if (cjk) {
    return cjk;
  }

  const experimental = configuration.get<boolean>(
    "experimental.detect_encoding",
    false
  );
  if (experimental) {
    const detected = chardet.analyse(buffer);
    const encodingPriorities = configuration.get<string[]>(
      "experimental.encoding_priority",
      []
    );

    if (!detected) {
      return null;
    }

    for (const pri of encodingPriorities) {
      for (const det of detected) {
        if (normaliseEncodingName(pri) === normaliseEncodingName(det.name)) {
          return normaliseEncodingName(det.name);
        }
      }
    }

    return null;
  }

  const detected = jschardet.detect(buffer.slice(0, 512 * 128)); // ensure to limit buffer for guessing due to https://github.com/aadsm/jschardet/issues/53

  if (!detected || !detected.encoding || detected.confidence < 0.8) {
    return null;
  }

  const encoding = detected.encoding;

  // Ignore encodings that cannot guess correctly
  // (http://chardet.readthedocs.io/en/latest/supported-encodings.html)
  if (0 <= IGNORE_ENCODINGS.indexOf(encoding.toLowerCase())) {
    return null;
  }

  const normalizedEncodingName = normaliseEncodingName(encoding);
  const mapped = JSCHARDET_TO_ICONV_ENCODINGS[normalizedEncodingName];

  return mapped || normalizedEncodingName;
}
