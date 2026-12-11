const startMarker = /^<{7}(?: .*)?$/;
const separatorMarker = /^={7}$/;
const endMarker = /^>{7}(?: .*)?$/;

/**
 * SVN writes conflict markers into the working file. If the file still holds a
 * complete marker set the conflict is unresolved and is safe to hand to the
 * merge editor; otherwise the file may already have been edited by hand.
 */
export function hasCompleteConflictMarkers(text: string): boolean {
  let state = 0;

  for (const line of text.split(/\r?\n/)) {
    if (state === 0 && startMarker.test(line)) {
      state = 1;
    } else if (state === 1 && separatorMarker.test(line)) {
      state = 2;
    } else if (state === 2 && endMarker.test(line)) {
      return true;
    } else if (startMarker.test(line)) {
      state = 1;
    }
  }

  return false;
}
