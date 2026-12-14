import * as assert from "assert";
import { Uri, workspace } from "vscode";
import { configuredEncoding, detectEncoding } from "../encoding";
import { iconv } from "../vscodeModules";

/**
 * Encoding detection for files read from a repository.
 *
 * The case this guards is the ordinary one: a source file with a Chinese
 * comment. `jschardet` scores such a short file below any usable threshold
 * (a single `/* 设备状态监测 *\/` comes back as ISO-8859-2 at 0.6), so the
 * old code fell back to UTF-8 and the comment opened as mojibake. Detection
 * now judges each CJK candidate by *what decoding it produces* rather than by
 * the detector's confidence, which does not depend on the file being long.
 */
function encode(text: string, encoding: string): Buffer {
  return Buffer.from(iconv.encode(text, encoding));
}

/** `undefined` stands for "no CJK encoding": any Latin result is fine. */
function assertDetected(
  buffer: Buffer,
  expected: string | undefined,
  label: string
) {
  const detected = detectEncoding(buffer);

  if (expected === undefined) {
    assert.ok(
      !/^(gb18030|big5|shiftjis|euckr)$/.test(detected ?? ""),
      `${label}: expected no CJK encoding, got ${detected}`
    );
    return;
  }

  assert.equal(detected, expected, label);
}

suite("Encoding detection", () => {
  const chineseComment = "/* 设备状态监测 */\nint main(void) { return 0; }\n";

  test("a short GBK file with one Chinese comment is GB18030", () => {
    // The regression: too short for jschardet to be sure, and exactly the
    // file a user opens to review a commit.
    assertDetected(encode(chineseComment, "gbk"), "gb18030", "short comment");
  });

  test("a two-character GBK file is still recognised", () => {
    assertDetected(encode("测试\n", "gbk"), "gb18030", "two characters");
  });

  test("a GBK file at a realistic source-file length is GB18030", () => {
    const source = [
      "#include <stdio.h>",
      "",
      "/* 读取板卡状态 */",
      "int read_status(void);",
      "",
      "int main(void)",
      "{",
      "    return read_status();",
      "}"
    ].join("\n");

    assertDetected(encode(source, "gbk"), "gb18030", "realistic source");
  });

  test("a long GBK file is GB18030", () => {
    const message =
      "/* 联锁重启后维护工作站偶发报机笼不在位故障 */\n" +
      "/* 全电子机笼VC1/VC3的3或者4灯位不亮，需要现场排查 */\n";

    assertDetected(encode(message, "gbk"), "gb18030", "long file");
  });

  test("GB18030 characters outside GBK are kept", () => {
    // `镕` is in GB18030 but not in GBK; decoding with the superset keeps it
    // instead of producing a replacement character.
    assertDetected(encode("镕 测试 说明 申报\n", "gb18030"), "gb18030", "ext");
  });

  test("a Big5 file is recognised as Big5, not GBK", () => {
    // The two use overlapping byte ranges: the wrong choice yields plausible
    // but wrong characters rather than an error, so the winner has to be the
    // encoding that reads as text.
    const traditional = "/* 設備狀態監測 */\nint main(void) { return 0; }\n";
    assertDetected(encode(traditional, "big5"), "big5", "traditional");
  });

  test("a Japanese file is recognised as Shift_JIS, not GBK", () => {
    const japanese =
      "#include <stdio.h>\n/* 基板の状態を読み取る */\nint read_status(void) { return 0; }\n";
    assertDetected(encode(japanese, "shift_jis"), "shiftjis", "japanese");
  });

  test("a Korean file is recognised as EUC-KR", () => {
    const korean =
      "/* 보드 상태 읽기 */\nint read_status(void) { return 0; }\n";
    assertDetected(encode(korean, "euckr"), "euckr", "korean");
  });

  test("UTF-8 content is never mistaken for a legacy encoding", () => {
    // GBK decodes UTF-8 Chinese byte pairs without error, so a detector that
    // consults a guesser first would corrupt perfectly good UTF-8. Returning
    // null means "the default", which is UTF-8.
    assertDetected(
      Buffer.from("/* 联锁重启后维护工作站偶发报机笼不在位故障 */\n", "utf8"),
      undefined,
      "utf8 chinese"
    );
    assertDetected(Buffer.from("测试\n", "utf8"), undefined, "utf8 short");
    assertDetected(
      Buffer.from("int main(void) { return 0; }\n", "utf8"),
      undefined,
      "ascii"
    );
  });

  test("a UTF-8 BOM wins over everything else", () => {
    assert.equal(
      detectEncoding(
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from("测试\n", "utf8")
        ])
      ),
      "utf8"
    );
  });

  test("Western European text is not claimed as CJK", () => {
    // A Latin-1 file must not come back as GB18030 just because the
    // statistical detectors are unsure: the decoding has to look like CJK
    // text, and accented Latin letters do not.
    for (const [text, label] of [
      ["Größe déjà vu à côté, français, élève très âgé\n", "french"],
      ["Größe und Länge der Straße, für die Prüfung\n", "german"],
      ["Añadió la configuración según la versión, ¿está bien?\n", "spanish"]
    ] as const) {
      assertDetected(encode(text, "latin1"), undefined, label);
    }
  });
});

/**
 * `configuredEncoding` separates "the user chose an encoding" from "the
 * setting's default".
 *
 * The distinction is the whole reason a GBK file opened as mojibake:
 * `workspace.getConfiguration("files").get("encoding")` returns "utf8" even
 * when the user never touched the setting, so code that treated it as a choice
 * never ran detection.
 */
suite("Configured encoding", () => {
  test("is unset when the user left files.encoding at its default", () => {
    assert.equal(configuredEncoding(), undefined);
  });

  test("reports a value the user actually set", async () => {
    const settings = workspace.getConfiguration("files");
    const previous = settings.inspect<string>("encoding")?.globalValue;

    try {
      await settings.update("encoding", "gbk", true);
      assert.equal(configuredEncoding(), "gbk");
      assert.equal(
        configuredEncoding(Uri.file("E:/some/checkout/board.c")),
        "gbk",
        "a scope must not hide a user-level setting"
      );
    } finally {
      await settings.update("encoding", previous, true);
    }
  });
});
