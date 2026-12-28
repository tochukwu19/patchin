#!/usr/bin/env node
// Stand-in for cloudflared in tests: `tunnel --url <local>` prints a quick-tunnel URL the way
// cloudflared does (on stderr, in a box) and stays up until killed.
// FAKE_CLOUDFLARED_FAIL=1 exits instead, like cloudflared does when it can't reach Cloudflare.
// FAKE_CLOUDFLARED_DIES=1 stops shortly after the link is up.
// FAKE_CLOUDFLARED_PID=<file> gets its process id.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (process.env.FAKE_CLOUDFLARED_LOG) fs.appendFileSync(process.env.FAKE_CLOUDFLARED_LOG, args.join(' ') + '\n');
if (args[0] === '--version') {
  process.stdout.write('cloudflared version 2026.11.0 (fake)\n');
  process.exit(0);
}
if (process.env.FAKE_CLOUDFLARED_FAIL) {
  process.stderr.write('ERR Failed to request quick Tunnel error="Post \\"https://api.trycloudflare.com/tunnel\\": dial tcp: no such host"\n');
  process.exit(1);
}
process.stderr.write(`INF Requesting new quick Tunnel on trycloudflare.com...
INF +--------------------------------------------------------------------------------------------+
INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |
INF |  https://fake-quick-words.trycloudflare.com                                                |
INF +--------------------------------------------------------------------------------------------+
`);
if (process.env.FAKE_CLOUDFLARED_PID) fs.writeFileSync(process.env.FAKE_CLOUDFLARED_PID, String(process.pid));
setInterval(() => {}, 1000);
if (process.env.FAKE_CLOUDFLARED_DIES) setTimeout(() => process.exit(1), 300);
