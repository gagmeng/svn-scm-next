import { posix as path } from "path";
import { commands, Uri, window, l10n } from "vscode";
import { Resource } from "../resource";
import { Command } from "./command";

export class OpenHeadFile extends Command {
  constructor() {
    super("svn.openHEADFile");
  }

  public async execute(
    arg?:
      | Resource
      | Uri
      | { uri: Uri; type: string }
      | { resourceUri?: unknown; type?: unknown }
  ) {
    let resource: Resource | undefined;

    if (arg instanceof Resource) {
      resource = arg;
    } else if (arg instanceof Uri) {
      resource = await this.getSCMResource(arg);
    } else if (arg && "uri" in arg && "type" in arg) {
      resource = new Resource(arg.uri, arg.type, undefined, undefined, true);
    } else if (arg && "resourceUri" in arg && arg.resourceUri instanceof Uri) {
      // Tree items from the Incoming Changes view carry `resourceUri` (+ a
      // `type` we publish for exactly this), not `uri`. Falling through to
      // the active-editor lookup opened the wrong file whenever the editor
      // focused a different working copy.
      const type =
        "type" in arg && typeof arg.type === "string" ? arg.type : "modified";
      resource = new Resource(arg.resourceUri, type, undefined, "none", true);
    } else {
      resource = await this.getSCMResource();
    }

    if (!resource) {
      return;
    }

    const HEAD = await this.getLeftResource(resource, "HEAD");

    const basename = path.basename(resource.resourceUri.path);
    if (!HEAD) {
      window.showWarningMessage(
        l10n.t("HEAD version of '{0}' is not available.", basename)
      );
      return;
    }

    const basedir = path.dirname(resource.resourceUri.path);

    const uri = HEAD.with({
      path: path.join(basedir, `(HEAD) ${basename}`) // change document title
    });

    return commands.executeCommand<void>("vscode.open", uri, {
      preview: true
    });
  }
}
