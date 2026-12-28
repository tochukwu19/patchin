// Stand-in for the internet in the --tunnel tests, loaded with NODE_OPTIONS=--import. The link's name
// doesn't exist at first, then the link answers 530 once (Cloudflare's "no tunnel here yet"), then 200.
// FAKE_NET=never: the name never turns up. FAKE_NET=blocked: name servers can't be reached.
import dns from 'node:dns/promises';
import https from 'node:https';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

const note = (what) => process.env.FAKE_NET_LOG && fs.appendFileSync(process.env.FAKE_NET_LOG, what + '\n');
const oops = (code) => Object.assign(new Error(code), { code });
const lookup = dns.lookup;
dns.lookup = (name, ...rest) => {
  if (name.endsWith('.trycloudflare.com')) note(`asked the system for ${name}`);
  return lookup(name, ...rest);
};
dns.resolveNs = async () => ['one.example', 'two.example'];
dns.resolve4 = async (name) => [name === 'one.example' ? '192.0.2.1' : '192.0.2.2'];
const asked = {};
dns.Resolver.prototype.resolve4 = async function (name) {
  const [server] = this.getServers();
  asked[server] = (asked[server] || 0) + 1;
  if (process.env.FAKE_NET === 'blocked') throw oops('ETIMEOUT');
  // The second server hears of the name one question later than the first.
  if (process.env.FAKE_NET === 'never' || asked[server] < (server === '192.0.2.1' ? 2 : 3)) throw oops('ENOTFOUND');
  note(`${server} knows ${name}`);
  return ['192.0.2.9'];
};
let answers = 0;
https.get = (url, options, done) => {
  const status = answers++ ? 200 : 530;
  options.lookup(new URL(url).hostname, {}, (err, ip) => note(`${status} from ${ip}`));
  setTimeout(() => done({ statusCode: status, resume() {} }), 5);
  return new EventEmitter();
};
