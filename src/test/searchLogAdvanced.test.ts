import * as assert from "assert";
import { parseDateRangeInput } from "../commands/searchLogAdvanced";

/**
 * `parseDateRangeInput` is the input-validation gate of the advanced log
 * search: undefined means "no date criterion", null means "user typed
 * something invalid" (which must surface as an error message, not a silent
 * unfiltered search), and a string is the svn `-r` argument.
 */
suite("parseDateRangeInput", () => {
  test("empty input means no date filter", () => {
    assert.strictEqual(parseDateRangeInput(""), undefined);
    assert.strictEqual(parseDateRangeInput("   "), undefined);
  });

  test("single date ranges from that day to HEAD", () => {
    assert.strictEqual(parseDateRangeInput("2024-01-15"), "{2024-01-15}:HEAD");
  });

  test("tilde-separated range maps to svn braces syntax", () => {
    assert.strictEqual(
      parseDateRangeInput("2024-01-15~2024-02-20"),
      "{2024-01-15}:{2024-02-20}"
    );
  });

  test("whitespace around parts is tolerated", () => {
    assert.strictEqual(
      parseDateRangeInput("  2024-01-15 ~ 2024-02-20  "),
      "{2024-01-15}:{2024-02-20}"
    );
  });

  test("malformed input is rejected, not silently ignored", () => {
    assert.strictEqual(parseDateRangeInput("hello"), null);
    assert.strictEqual(parseDateRangeInput("2024-1-5"), null);
    assert.strictEqual(parseDateRangeInput("2024/01/15"), null);
    assert.strictEqual(parseDateRangeInput("2024-01-15~"), null);
    assert.strictEqual(parseDateRangeInput("~2024-01-15"), null);
    assert.strictEqual(
      parseDateRangeInput("2024-01-15~2024-02-20~2024-03-01"),
      null
    );
  });
});
