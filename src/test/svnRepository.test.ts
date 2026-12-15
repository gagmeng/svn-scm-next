import * as assert from "assert";
import { ConstructorPolicy, ICpOptions, ISvnOptions } from "../common/types";
import { Svn } from "../svn";
import SvnError from "../svnError";
import { Repository } from "../svnRepository";

suite("Svn Repository Tests", () => {
  let svn: Svn | null;
  const options = {
    svnPath: "svn",
    version: "1.9"
  } as ISvnOptions;

  suiteSetup(async () => {
    // svn = new Svn(options);
  });

  suiteTeardown(() => {
    svn = null;
  });

  test("Test getStatus", async () => {
    svn = new Svn(options);
    const repository = await new Repository(
      svn,
      "/tmp",
      "/tpm",
      ConstructorPolicy.LateInit
    );
    repository.exec = async (_args: string[], _options?: ICpOptions) => {
      return {
        exitCode: 1,
        stderr: "",
        stdout: `<?xml version="1.0" encoding="UTF-8"?> <status> <target path="."> <entry path="test.php"> <wc-status item="modified" revision="19" props="none"> <commit revision="19"> <author>chris</author> <date>2018-09-06T17:26:59.815389Z</date> </commit> </wc-status> </entry> <entry path="newfiletester.php"> <wc-status item="modified" revision="19" props="none"> <commit revision="19"> <author>chris</author> <date>2018-09-06T17:26:59.815389Z</date> </commit> </wc-status> </entry> <entry path="added.php"> <wc-status item="unversioned" props="none"> </wc-status> </entry> <against revision="19"/> </target> </status>`
      };
    };

    const status = await repository.getStatus({});

    assert.equal(status[0].path, "test.php");
    assert.equal(status[1].path, "newfiletester.php");
    assert.equal(status[2].path, "added.php");
  });

  test("Test rename", async () => {
    svn = new Svn(options);
    const repository = await new Repository(
      svn,
      "/tmp",
      "/tpm",
      ConstructorPolicy.LateInit
    );
    repository.exec = async (args: string[], _options?: ICpOptions) => {
      assert.equal(args[0].includes("rename"), true);
      assert.equal(args[1].includes("test.php"), true);
      assert.equal(args[2].includes("tester.php"), true);

      return {
        exitCode: 1,
        stderr: "",
        stdout: `
        A         test.php
        D         tester.php
        `
      };
    };

    await repository.rename("test.php", "tester.php");
  });

  test("propgetOptional treats only property-not-found as unset", async () => {
    svn = new Svn(options);
    const repository = await new Repository(
      svn,
      "/tmp",
      "/tmp",
      ConstructorPolicy.LateInit
    );
    repository.exec = async () => {
      throw new SvnError({
        message: "Failed to execute svn",
        stderr:
          "svn: warning: W200017: Property 'svn:eol-style' not found on 'f.txt'\nsvn: E200000: A problem occurred; see other errors for details",
        exitCode: 1
      });
    };
    assert.strictEqual(
      await repository.propgetOptional("svn:eol-style", "/tmp/f.txt"),
      undefined
    );

    repository.exec = async () => {
      throw new SvnError({
        message: "Failed to execute svn",
        stderr: "svn: E170001: Authentication required",
        exitCode: 1
      });
    };
    await assert.rejects(
      () => repository.propgetOptional("svn:eol-style", "/tmp/f.txt"),
      (error: any) => error instanceof SvnError
    );
  });

  test("Test lock with default message", async () => {
    svn = new Svn(options);
    const repository = await new Repository(
      svn,
      "/tmp",
      "/tmp",
      ConstructorPolicy.LateInit
    );
    repository.exec = async (args: string[], _options?: ICpOptions) => {
      assert.equal(args[0], "lock");
      assert.equal(args[1], "-m");
      assert.equal(args[2], "Locking for changes");
      assert.equal(args[3].includes("test.php"), true);

      return {
        exitCode: 0,
        stderr: "",
        stdout: "'test.php' locked by user 'testuser'."
      };
    };

    await repository.lock(["test.php"]);
  });
});
