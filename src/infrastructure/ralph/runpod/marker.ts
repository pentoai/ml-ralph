import { tmpdir } from "node:os";
import { join } from "node:path";

/** Where `remote-exec` leaves a marker when its command finished, so the caller knows no cleanup is needed */
export const doneMarker = (token: string) =>
  join(tmpdir(), "ml-ralph-remote", `${token}.done`);
