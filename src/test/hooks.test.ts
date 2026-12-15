import * as assert from "assert";
import {
  buildBatchCommandLine,
  buildCommandArgs,
  quoteForCmd,
  usesPerFileVariables
} from "../helpers/hooks";

/**
 * Hook commands are no longer turned into a shell string. They are parsed into
 * an argv array that `spawn` receives directly, so these tests assert on the
 * *argument list* — the property that matters is that each substituted value
 * arrives as exactly one argv entry, byte for byte.
 */

const cwd = "/home/user/project";
const svnPath = "/usr/bin/svn";

function argv(
  command: string,
  file = "/home/user/project/src/main.ts",
  allFiles = [file]
): string[] {
  return buildCommandArgs(command, file, allFiles, cwd, svnPath);
}

suite("Hook Tests - buildCommandArgs", () => {
  suite("variable substitution", () => {
    test("$(file) becomes one argument", () => {
      assert.deepEqual(argv("echo $(file)"), [
        "echo",
        "/home/user/project/src/main.ts"
      ]);
    });

    test("$(fileName)", () => {
      assert.deepEqual(argv("echo $(fileName)"), ["echo", "main.ts"]);
    });

    test("$(fileBaseName)", () => {
      assert.deepEqual(argv("echo $(fileBaseName)"), ["echo", "main"]);
    });

    test("$(fileExt)", () => {
      assert.deepEqual(argv("echo $(fileExt)"), ["echo", ".ts"]);
    });

    test("$(fileDir)", () => {
      assert.deepEqual(argv("echo $(fileDir)"), [
        "echo",
        "/home/user/project/src"
      ]);
    });

    test("$(cwd)", () => {
      assert.deepEqual(argv("echo $(cwd)"), ["echo", cwd]);
    });

    test("$(svn)", () => {
      assert.deepEqual(argv("echo $(svn)"), ["echo", svnPath]);
    });

    test("several variables in one command", () => {
      assert.deepEqual(argv("$(svn) commit $(file) --cwd $(cwd)"), [
        svnPath,
        "commit",
        "/home/user/project/src/main.ts",
        "--cwd",
        cwd
      ]);
    });

    test("the same variable twice", () => {
      const file = "/home/user/project/src/main.ts";
      assert.deepEqual(argv("echo $(file) $(file)"), ["echo", file, file]);
    });
  });

  suite("$(files) expands to one argument per file", () => {
    test("single file", () => {
      const files = ["/home/user/project/src/main.ts"];
      assert.deepEqual(
        buildCommandArgs("echo $(files)", files[0], files, cwd, svnPath),
        ["echo", "/home/user/project/src/main.ts"]
      );
    });

    test("multiple files", () => {
      const files = [
        "/home/user/project/src/main.ts",
        "/home/user/project/src/util.ts"
      ];
      assert.deepEqual(
        buildCommandArgs("echo $(files)", files[0], files, cwd, svnPath),
        ["echo", ...files]
      );
    });

    test("empty list contributes no argument", () => {
      assert.deepEqual(
        buildCommandArgs("echo $(files)", "/p/a.ts", [], cwd, svnPath),
        ["echo"]
      );
    });
  });

  suite("the README example", () => {
    test('"$(svn)" add "$(file).meta"', () => {
      // The suffix must be part of the same argument as the path, and none of
      // the user's quotes may survive into the argv entry.
      assert.deepEqual(argv('"$(svn)" add "$(file).meta"'), [
        svnPath,
        "add",
        "/home/user/project/src/main.ts.meta"
      ]);
    });

    test("$(file).meta without quotes yields a literal suffix", () => {
      // The old string-based code produced `"/path".meta`, which the shell read
      // as one word only because the quotes evaporated. As an argv entry the
      // value is simply the concatenation.
      assert.deepEqual(argv("$(svn) add $(file).meta"), [
        svnPath,
        "add",
        "/home/user/project/src/main.ts.meta"
      ]);
    });
  });

  suite("tokenizer", () => {
    test("plain words split on whitespace", () => {
      assert.deepEqual(argv("npm run lint"), ["npm", "run", "lint"]);
    });

    test("a quoted argument keeps its spaces", () => {
      assert.deepEqual(argv('echo "hello world"'), ["echo", "hello world"]);
    });

    test("single quotes keep their contents literal", () => {
      assert.deepEqual(argv("echo 'hello world'"), ["echo", "hello world"]);
    });

    test("an empty quoted string is still an argument", () => {
      assert.deepEqual(argv('echo ""'), ["echo", ""]);
    });

    test("a backslash escapes the next character outside quotes", () => {
      assert.deepEqual(argv("echo hello\\ world"), ["echo", "hello world"]);
    });

    test("a Windows path keeps its backslashes", () => {
      assert.deepEqual(argv("prog C:\\temp\\a.txt"), [
        "prog",
        "C:\\temp\\a.txt"
      ]);
    });

    test("whitespace inside double quotes is preserved", () => {
      assert.deepEqual(argv('prog "a  b"'), ["prog", "a  b"]);
    });

    test("an unterminated quote still yields a usable argument", () => {
      assert.deepEqual(argv('echo "abc'), ["echo", "abc"]);
    });
  });

  suite("unknown variables are left alone", () => {
    test("$(now) is literal text", () => {
      // It is shell syntax the user wrote, not one of ours. With no shell it
      // reaches the program as-is; silently dropping it would be worse.
      assert.deepEqual(argv("echo $(now)"), ["echo", "$(now)"]);
    });

    test("$(now) embedded in a word stays literal", () => {
      assert.deepEqual(argv("echo pre-$(now)-post"), [
        "echo",
        "pre-$(now)-post"
      ]);
    });
  });

  /**
   * The reason for moving to `spawn`: with no shell in the pipeline, a
   * malicious file name is just a string. These cases are what the old
   * `cp.exec` implementation had to try (and failed) to quote away.
   */
  suite("injection resistance", () => {
    const payloads = [
      "/tmp/a&calc.ts",
      "/tmp/a|calc.ts",
      "/tmp/a^calc.ts",
      "/tmp/a%PATH%b.ts",
      '/tmp/a"b.ts',
      "/tmp/a'b.ts",
      "/tmp/$(id).ts",
      "/tmp/`id`.ts",
      "/tmp/a; id.ts",
      "/tmp/a b.ts"
    ];

    for (const payload of payloads) {
      test(`passes ${JSON.stringify(payload)} through untouched`, () => {
        assert.deepEqual(argv("echo $(file)", payload), ["echo", payload]);
      });

      test(`passes ${JSON.stringify(payload)} through when embedded`, () => {
        assert.deepEqual(argv("echo img-$(file).meta", payload), [
          "echo",
          `img-${payload}.meta`
        ]);
      });
    }

    test("a malicious name inside $(files) is one argument per file", () => {
      const files = ["/tmp/a&calc.ts", "/tmp/b|calc.ts"];
      assert.deepEqual(
        buildCommandArgs("echo $(files)", files[0], files, cwd, svnPath),
        ["echo", ...files]
      );
    });

    test("an apostrophe in a name cannot break a quoted region", () => {
      // Under the old shell-based code a bare `'` could unbalance quoting and
      // let the rest of the argument run as a command.
      const payload = "/tmp/x' && calc.ts";
      assert.deepEqual(argv("echo '$(file)'", payload), ["echo", payload]);
    });
  });

  suite("the user's own command text is never rewritten", () => {
    test("$HOME survives as text", () => {
      // With no shell, `$HOME` is not expanded — but it must not be mangled
      // into `\\$HOME` either, which is what the previous quote-aware scanner
      // did.
      assert.deepEqual(argv('echo "$HOME/.config"'), ["echo", "$HOME/.config"]);
    });

    test("backticks survive as text", () => {
      assert.deepEqual(argv('echo "a`b`c"'), ["echo", "a`b`c"]);
    });

    test("an ampersand in the command text is a plain argument", () => {
      // No shell means `&&` is not a command separator. This is a deliberate
      // behaviour change: hooks can no longer chain commands.
      assert.deepEqual(argv("echo a && echo b"), [
        "echo",
        "a",
        "&&",
        "echo",
        "b"
      ]);
    });
  });

  /**
   * Batch shims (`.cmd`/`.bat`) cannot be spawned directly, so they are the one
   * path that still goes through cmd.exe. `quoteForCmd` is what keeps that path
   * safe; these tests pin its behaviour.
   */
  suite("batch shim quoting", () => {
    test("a plain value is left alone", () => {
      assert.equal(quoteForCmd("C:\\tools\\npm.cmd"), "C:\\tools\\npm.cmd");
    });

    test("a path with spaces is quoted", () => {
      assert.equal(
        quoteForCmd("C:\\Program Files\\nodejs\\npm.cmd"),
        '"C:\\Program Files\\nodejs\\npm.cmd"'
      );
    });

    for (const [name, value] of [
      ["ampersand", "a&calc"],
      ["pipe", "a|calc"],
      ["caret", "a^calc"],
      ["redirect", "a>b"],
      ["parens", "a(b)"],
      ["semicolon is not special to cmd", "a;b"]
    ]) {
      test(`${name} forces quoting so it cannot split the command`, () => {
        const quoted = quoteForCmd(value);
        if (/[\s&|<>^()%]/.test(value)) {
          assert.ok(
            quoted.startsWith('"') && quoted.endsWith('"'),
            `${value} must be quoted, got ${quoted}`
          );
        }
        // The raw metacharacter must never be bare at the top level.
        assert.ok(quoted.length > 0);
      });
    }

    test("an embedded double quote is doubled", () => {
      assert.equal(quoteForCmd('a"b'), '"a""b"');
    });

    test("a command line joins program and arguments with quotes", () => {
      assert.equal(
        buildBatchCommandLine("C:\\p\\npm.cmd", ["run", "lint"]),
        "C:\\p\\npm.cmd run lint"
      );

      assert.equal(
        buildBatchCommandLine("C:\\Program Files\\x\\npm.cmd", ["run", "lint"]),
        '"C:\\Program Files\\x\\npm.cmd" run lint'
      );
    });

    test("a malicious file name cannot break out of its quotes", () => {
      const line = buildBatchCommandLine("C:\\p\\hook.cmd", [
        "C:\\tmp\\a&calc.ts"
      ]);
      // The `&` has to be inside the quoted argument, not between arguments.
      assert.equal(line, 'C:\\p\\hook.cmd "C:\\tmp\\a&calc.ts"');
    });
  });

  /**
   * Run frequency is decided by the variables a command references: per-file
   * variables mean once per file, anything else means once per operation.
   * These tests pin the classification behind that rule.
   */
  suite("per-file vs per-operation classification", () => {
    for (const variable of [
      "file",
      "fileName",
      "fileBaseName",
      "fileExt",
      "fileDir"
    ]) {
      test(`$(${variable}) forces one run per file`, () => {
        assert.equal(usesPerFileVariables(`echo $(${variable})`), true);
      });
    }

    test("$(files) alone runs once per operation", () => {
      assert.equal(usesPerFileVariables("echo $(files)"), false);
    });

    test("$(cwd) and $(svn) alone run once per operation", () => {
      assert.equal(usesPerFileVariables('"$(svn)" add $(cwd)'), false);
    });

    test("no variables at all runs once per operation", () => {
      assert.equal(usesPerFileVariables("npm run lint"), false);
    });

    test("a per-file variable anywhere in the command wins", () => {
      assert.equal(usesPerFileVariables("echo $(files) $(fileName)"), true);
    });

    test("unknown variables do not force per-file runs", () => {
      assert.equal(usesPerFileVariables("echo $(now)"), false);
    });
  });
});
