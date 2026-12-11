import { Disposable } from "vscode";
import * as semver from "semver";
import { setVscodeContext } from "../util";

export class IsSvn110orGreater implements Disposable {
  constructor(svnVersion: string) {
    const is110orGreater = semver.satisfies(svnVersion, ">= 1.10");

    setVscodeContext("isSvn110orGreater", is110orGreater);
  }

  dispose() {}
}
