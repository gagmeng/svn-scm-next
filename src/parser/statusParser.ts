import * as xml2js from "xml2js";
import { xml2jsParseSettings } from "../common/constants";
import { IEntry, IFileStatus, IWcStatus } from "../common/types";

function processEntry(
  entry: IEntry | IEntry[],
  changelist?: string
): IFileStatus[] {
  if (Array.isArray(entry)) {
    const list: IFileStatus[] = [];
    entry.forEach((e: any) => {
      const r = processEntry(e, changelist);
      if (r) {
        list.push(...r);
      }
    });
    return list;
  }

  // `locked` must mean *only* a working-copy lock (needs `svn cleanup`).
  // Folding `repos-status.lock` in here made classification treat a file
  // locked by someone else as if the working copy itself were locked, and the
  // entry — including its local modifications — vanished from the SCM view.
  // The server-side lock stays available on `reposStatus` for decoration.
  const wcStatus: IWcStatus = {
    locked: !!entry.wcStatus.wcLocked && entry.wcStatus.wcLocked === "true",
    switched: !!entry.wcStatus.switched && entry.wcStatus.switched === "true",
    treeConflicted:
      !!entry.wcStatus.treeConflicted &&
      entry.wcStatus.treeConflicted === "true"
  };

  const r: IFileStatus = {
    changelist,
    path: entry.path,
    status: entry.wcStatus.item,
    props: entry.wcStatus.props,
    wcStatus,
    reposStatus: entry.reposStatus
  };

  if (entry.wcStatus.movedTo && r.status === "deleted") {
    return [];
  }
  if (entry.wcStatus.movedFrom && r.status === "added") {
    r.rename = entry.wcStatus.movedFrom;
  }
  if (entry.wcStatus.commit) {
    r.commit = {
      revision: entry.wcStatus.commit.revision,
      author: entry.wcStatus.commit.author,
      date: entry.wcStatus.commit.date
    };
  }

  return [r];
}

function xmlToStatus(xml: any) {
  const statusList: IFileStatus[] = [];
  if (xml.target) {
    const targets = Array.isArray(xml.target) ? xml.target : [xml.target];
    targets.forEach((target: any) => {
      if (target.entry) {
        statusList.push(...processEntry(target.entry));
      }
    });
  }

  if (xml.changelist) {
    if (!Array.isArray(xml.changelist)) {
      xml.changelist = [xml.changelist];
    }

    xml.changelist.forEach((change: any) => {
      statusList.push(...processEntry(change.entry, change.name));
    });
  }

  return statusList;
}

export async function parseStatusXml(content: string): Promise<IFileStatus[]> {
  return new Promise<IFileStatus[]>((resolve, reject) => {
    xml2js.parseString(content, xml2jsParseSettings, (err, result) => {
      if (err) {
        // Reject with the actual error: a bare `reject()` left every XML
        // parse failure indistinguishable from an empty status.
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const statusList: IFileStatus[] = xmlToStatus(result);

      resolve(statusList);
    });
  });
}
