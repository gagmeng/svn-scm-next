import * as assert from "assert";
import { classifyReverseMergeError } from "../historyView/common";

/**
 * `svn merge -c -REV` reports these two recoverable failures as plain
 * messages, so the classification is what decides whether the user is told to
 * update first or to clear blocking paths. Both spellings below are the ones
 * real `svn` 1.9 emits.
 */
suite("Reverse merge error classification", () => {
  test("a mixed-revision working copy is recognised by its error code", () => {
    const stderr =
      "svn: E195020: Cannot merge into mixed-revision working copy [1:3]; try updating first";

    assert.equal(classifyReverseMergeError(stderr), "mixed-revisions");
  });

  test("a mixed-revision working copy is recognised by its wording alone", () => {
    assert.equal(
      classifyReverseMergeError(
        "Cannot merge into mixed-revision working copy"
      ),
      "mixed-revisions"
    );
  });

  test("an outstanding merge is recognised", () => {
    const stderr =
      "svn: E195019: A previous operation left local modifications or a merge in progress; Skip the merge";

    assert.equal(classifyReverseMergeError(stderr), "local-changes");
  });

  test("the hint to skip the merge alone is enough", () => {
    assert.equal(
      classifyReverseMergeError(
        "use 'svn merge --record-only' or Skip the merge"
      ),
      "local-changes"
    );
  });

  test("an unrelated failure stays unknown so its raw text is shown", () => {
    const stderr = "svn: E170013: Unable to connect to a repository";

    assert.equal(classifyReverseMergeError(stderr), "unknown");
  });

  test("an empty message is unknown rather than a false match", () => {
    assert.equal(classifyReverseMergeError(""), "unknown");
  });

  test("mixed revisions win over local changes when both words appear", () => {
    // A mixed-revision working copy must be updated first; telling the user to
    // clear local modifications would not fix anything.
    const stderr =
      "E195020: Cannot merge into mixed-revision working copy; local modifications exist";

    assert.equal(classifyReverseMergeError(stderr), "mixed-revisions");
  });
});
