import * as path from "path";
import Mocha from "mocha";
import { glob } from "glob";

export function run(): Promise<void> {
  // Create the mocha test
  const mocha = new Mocha({
    ui: "tdd",
    timeout: 30000, // default timeout: 10 seconds
    retries: 1,
    color: true
  });

  const testsRoot = path.resolve(__dirname, "..");

  // `SVN_TEST_GREP=logTablePanel` runs a single file while diagnosing one
  // failure; the full suite stays the default.
  const grep = process.env.SVN_TEST_GREP;

  return new Promise((c, e) => {
    glob("**/**.test.js", { cwd: testsRoot })
      .then(files => {
        // Add files to the test suite
        files
          .filter(f => !grep || f.includes(grep))
          .forEach((f: string) => mocha.addFile(path.resolve(testsRoot, f)));

        try {
          // Run the mocha test
          mocha.run((failures: number) => {
            if (failures > 0) {
              e(new Error(`${failures} tests failed.`));
            } else {
              c();
            }
          });
        } catch (err) {
          e(err);
        }
      })
      .catch(e);
  });
}
