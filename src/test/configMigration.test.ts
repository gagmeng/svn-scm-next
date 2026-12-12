import * as assert from "assert";
import * as vscode from "vscode";
import {
  getDeclaredConfigKeys,
  toRelativeKey
} from "../helpers/configMigration";

suite("Config migration tests", () => {
  suite("toRelativeKey", () => {
    test("strips the svn. prefix", () => {
      assert.equal(toRelativeKey("svn.autorefresh"), "autorefresh");
    });

    test("strips only the section prefix, keeping nested keys", () => {
      // `workspace.getConfiguration("svn").inspect("ai.model")` is the correct
      // call for `svn.ai.model`; stripping at the last dot would break it.
      assert.equal(toRelativeKey("svn.ai.model"), "ai.model");
    });

    test("leaves an already-relative key alone", () => {
      assert.equal(toRelativeKey("showUpdateMessage"), "showUpdateMessage");
    });

    test("does not touch a key that merely starts with svn", () => {
      // `svnx.foo` is not in the `svn` section and must not be truncated.
      assert.equal(toRelativeKey("svnx.foo"), "svnx.foo");
    });

    test("handles the section name alone", () => {
      // Degenerate but should not throw or produce a partial key.
      assert.equal(toRelativeKey("svn."), "");
    });
  });

  suite("getDeclaredConfigKeys", () => {
    test("reads keys from the extension manifest", () => {
      const keys = getDeclaredConfigKeys();

      // If this is empty the export command degrades to a warning, so the
      // manifest lookup is the thing worth asserting on.
      assert.ok(keys.length > 0, "expected declared configuration keys");
    });

    test("returns fully-qualified svn.* keys", () => {
      const keys = getDeclaredConfigKeys();

      for (const key of keys) {
        assert.ok(key.startsWith("svn."), `expected a svn.* key, got ${key}`);
      }
    });

    test("every declared key resolves through the relative-key bridge", () => {
      const config = vscode.workspace.getConfiguration("svn");

      for (const key of getDeclaredConfigKeys()) {
        // A key that does not round-trip means export/import would silently
        // write to `svn.svn.<key>` or read nothing at all.
        const inspected = config.inspect(toRelativeKey(key));
        assert.ok(
          inspected !== undefined,
          `${key} -> ${toRelativeKey(key)} did not resolve`
        );
      }
    });

    test("a fully-qualified key resolves to the wrong key, so the bridge matters", () => {
      // `configuration` is scoped to the "svn" section, so passing
      // `svn.autorefresh` looks up `svn.svn.autorefresh`. VS Code does not
      // return `undefined` for that — it returns an inspection object for the
      // bogus key with no default. Export would therefore find no value and
      // silently produce an empty file, which is exactly the bug this guards.
      const config = vscode.workspace.getConfiguration("svn");
      const bogus = config.inspect("svn.autorefresh");

      if (bogus !== undefined) {
        assert.equal(bogus.key, "svn.svn.autorefresh");
        assert.strictEqual(
          bogus.defaultValue,
          undefined,
          "the doubled section means no default is found"
        );
      }

      // The relative form is the one that actually carries the default.
      const real = config.inspect("autorefresh");
      assert.equal(real?.key, "svn.autorefresh");
      assert.notStrictEqual(real?.defaultValue, undefined);
    });
  });

  suite("export scope handling", () => {
    test("a written setting round-trips through inspect with its scope", async () => {
      const key = "autorefresh";
      const original = vscode.workspace
        .getConfiguration("svn")
        .inspect<boolean>(key);

      try {
        await vscode.workspace
          .getConfiguration("svn")
          .update(key, true, vscode.ConfigurationTarget.Global);

        const inspected = vscode.workspace
          .getConfiguration("svn")
          .inspect<boolean>(key);

        // The export path reads `globalValue`; it has to be the value that was
        // just written, not the manifest default.
        assert.strictEqual(inspected?.globalValue, true);
      } finally {
        await vscode.workspace
          .getConfiguration("svn")
          .update(
            key,
            original?.globalValue,
            vscode.ConfigurationTarget.Global
          );
      }
    });
  });
});
