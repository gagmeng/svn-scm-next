import * as assert from "assert";
import { CancellationError } from "vscode";
import { isCancellationError } from "../cancellation";
import { svnErrorCodes } from "../svn";
import SvnError from "../svnError";
import { decodeText, StreamingTextDecoder } from "../encoding";
import { iconv } from "../vscodeModules";
import { isValidKeyword } from "../commands/editFileProperties";

suite("Cancellation detection", () => {
  test("recognises VS Code CancellationError", () => {
    assert.strictEqual(isCancellationError(new CancellationError()), true);
  });

  test("recognises a cancelled SVN process error", () => {
    const error = new SvnError({
      message: "svn log was cancelled",
      svnErrorCode: svnErrorCodes.Cancelled
    });
    assert.strictEqual(isCancellationError(error), true);
  });

  test("recognises cancel-shaped errors by message or name", () => {
    assert.strictEqual(isCancellationError(new Error("Canceled")), true);
    assert.strictEqual(isCancellationError({ name: "Canceled" }), true);
  });

  test("does not treat ordinary failures as cancellation", () => {
    assert.strictEqual(isCancellationError(new Error("boom")), false);
    assert.strictEqual(
      isCancellationError(
        new SvnError({ message: "Failed", svnErrorCode: "E170001" })
      ),
      false
    );
    assert.strictEqual(isCancellationError(undefined), false);
  });
});

suite("Streaming text decoding", () => {
  test("decodeText decodes GBK text", () => {
    const buffer = Buffer.from(iconv.encode("中文提交日志", "gbk"));
    assert.strictEqual(decodeText(buffer), "中文提交日志");
  });

  test("StreamingTextDecoder survives a multibyte character split across chunks", () => {
    const bytes = Buffer.from(iconv.encode("中文提交", "gbk"));
    const decoder = new StreamingTextDecoder();
    // Feed one byte at a time through the stream.
    let text = "";
    for (const byte of bytes) {
      text = decoder.write(Buffer.from([byte]));
    }
    assert.strictEqual(text, "中文提交");
  });

  test("StreamingTextDecoder keeps UTF-8 intact across a split chunk", () => {
    const bytes = Buffer.from("中文提交", "utf8");
    const decoder = new StreamingTextDecoder();
    decoder.write(bytes.subarray(0, 4));
    assert.strictEqual(decoder.write(bytes.subarray(4)), "中文提交");
  });
});

suite("svn:keywords validation", () => {
  test("accepts all standard keywords", () => {
    for (const keyword of [
      "URL",
      "HeadURL",
      "Author",
      "LastChangedBy",
      "Date",
      "LastChangedDate",
      "Rev",
      "Revision",
      "LastChangedRevision",
      "Id",
      "Header"
    ]) {
      assert.strictEqual(isValidKeyword(keyword), true, keyword);
    }
  });

  test("accepts custom Name=format definitions", () => {
    assert.strictEqual(isValidKeyword("MyKeyword=%r%_%a%_%P"), true);
  });

  test("rejects unknown or malformed keywords", () => {
    for (const keyword of ["Bogus", "myKeyword", "Name=", "=foo", "1Bad=%r"]) {
      assert.strictEqual(isValidKeyword(keyword), false, keyword);
    }
  });
});
