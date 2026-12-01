/**
 * Test preload - point the user-level config at a temp dir so tests never touch ~/.config/ml-ralph
 */

import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// macOS's tmpdir (/var/folders/...) is a symlink into /private/var. Tests compare paths the
// code resolved with realpath against paths built from tmpdir(), so resolve it once here, as
// it already is on Linux CI.
process.env.TMPDIR = realpathSync(tmpdir());

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "ml-ralph-xdg-"));
