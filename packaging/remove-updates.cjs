// Installed beside node.exe. Only the install-local downloaded versions belong
// to the uninstaller. The user's service database lives outside this directory.
const fs = require('node:fs');
const path = require('node:path');

const root = fs.realpathSync(path.join(__dirname, '..'));
const updates = path.join(root, '.codex-proxy-updates');
if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name === 'codex-proxy') {
  // rm treats directory symlinks and junctions as links, including the root.
  fs.rmSync(updates, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
