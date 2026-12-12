import fs from 'fs';
import os from 'os';
import path from 'path';

// Hermetic CodeThon home for the whole suite: tests must never read, write,
// or delete the developer's real ~/.codethon (see issue #9). Config paths
// resolve CODETHON_HOME lazily (utils/home.ts), and the Conf store is
// created lazily on first use, so setting this before any test runs is
// sufficient even though every file shares one fork.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-test-home-'));
process.env.CODETHON_HOME = home;
