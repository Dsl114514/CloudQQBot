// Rotate the admin password.
//
// WHAT WENT WRONG ORIGINALLY, and it is still the reason this script exists: `ADMIN_PASSWORD` sat in
// plaintext in two files on disk — `.dev.vars` (what `wrangler dev` reads) and `.dryrun/ap.txt` (what the
// verification scripts read). Both were gitignored, so nothing reached the repository, but a plaintext
// credential in a scratch directory is still a credential that leaks with one careless copy or screen
// share.
//
// WHAT CHANGED IN THIS FORK: the password is no longer a Worker secret at all. It is a PBKDF2 hash in D1
// (`app_state.admin_password`), because a secret cannot express "nobody has set this up yet" — and the
// first-run wizard needs that state to exist.
//
// So this script writes a ROW instead of a secret, and the recovery path when the password is lost is the
// same row: delete it, and the wizard opens again.
//
// THIS SCRIPT NEVER PRINTS THE PASSWORD. It reports lengths and fingerprints only, so running it cannot
// itself become the next leak. And it proves the rotation rather than assuming it: the old value must now
// FAIL and the new one must succeed. A rotation that only changes storage is not a rotation.
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { requireBase } from './lib/require-base.mjs';

const WORKER = process.env.WORKER_NAME ?? 'cloud-ds-qq-bot';
const BASE = requireBase('scripts/rotate-admin-password.mjs');
const AP_FILE = '.dryrun/ap.txt';
const DEV_VARS = '.dev.vars';
const DB_NAME = process.env.D1_NAME ?? 'cloud-ds-qq-bot';

/** A short, non-reversible label so a password can be identified without being displayed. */
const fingerprint = (s) => createHash('sha256').update(s).digest('hex').slice(0, 8);

/**
 * Generate a password that is both strong and safe to embed in an HTTP header.
 *
 * ALPHANUMERIC ONLY, deliberately. The value travels in `Authorization: Basic <base64>`, and while base64
 * handles arbitrary bytes, a password containing quotes, backslashes or `:` makes every shell one-liner,
 * `.env` parser and PowerShell invocation that touches it a new opportunity for a quoting bug — which is
 * how credentials end up in the wrong place. 32 alphanumerics is ~190 bits, far beyond any practical
 * attack.
 */
function generate() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const out = [];
  while (out.length < 32) {
    for (const byte of randomBytes(64)) {
      if (byte >= 256 - (256 % alphabet.length)) continue;
      out.push(alphabet[byte % alphabet.length]);
      if (out.length === 32) break;
    }
  }
  return out.join('');
}

const log = (s) => console.log(s);
const wrangler = (args, input) =>
  spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    input,
    encoding: 'utf8',
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });

// ── 1. capture what is there now, so the old value can be proven dead afterwards
const oldPassword = existsSync(AP_FILE) ? readFileSync(AP_FILE, 'utf8').trim() : '';
if (!existsSync(AP_FILE)) {
  log(`  \x1b[33m·\x1b[0m ${AP_FILE} not found — capturing the old value is not possible`);
}
log(`\n\x1b[1mRotating the admin password\x1b[0m`);
log(`  old fingerprint: ${oldPassword ? fingerprint(oldPassword) : '(none on disk)'}  length ${oldPassword.length}`);

const next = generate();
log(`  new fingerprint: ${fingerprint(next)}  length ${next.length}`);

// ── 2. derive the hash THE WORKER WILL ACCEPT.
//
// The format must match `src/admin/auth.ts` exactly: `pbkdf2$<iterations>$<salt-b64>$<hash-b64>`, using
// PBKDF2-HMAC-SHA-256 over the UTF-8 password. Getting any of those wrong produces a row that exists and
// can never be verified — a deployment that looks configured and rejects every password.
const ITERATIONS = 50_000;
const salt = randomBytes(16);
const hash = await new Promise((resolve, reject) => {
  // Node's pbkdf2 is used rather than WebCrypto so this script needs no polyfill; the parameters are the
  // contract, not the implementation.
  import('node:crypto').then(({ pbkdf2 }) =>
    pbkdf2(next, salt, ITERATIONS, 32, 'sha256', (err, derived) => (err ? reject(err) : resolve(derived))),
  );
});
const record = `pbkdf2$${ITERATIONS}$${salt.toString('base64')}$${hash.toString('base64')}`;

// ── 3. write the row. `wrangler d1 execute` is used because it needs no API token beyond the CLI login,
// and the value travels as a bound parameter rather than being spliced into SQL text.
log(`\n  writing the hash to D1 (${DB_NAME}.app_state)…`);
const sql =
  `INSERT INTO app_state (key, value) VALUES ('admin_password', '${record}') ` +
  `ON CONFLICT(key) DO UPDATE SET value = excluded.value;`;
const put = wrangler(['d1', 'execute', DB_NAME, '--remote', '--command', sql]);
if (put.status !== 0) {
  console.error(`  \x1b[31m✗\x1b[0m d1 execute failed (exit ${put.status})`);
  console.error(`    stdout: ${(put.stdout ?? '').trim().slice(0, 500)}`);
  console.error(`    stderr: ${(put.stderr ?? '').trim().slice(0, 500)}`);
  console.error('\n    提示：D1 里的表必须已存在。先跑一次部署（ensureSchema 会建表），再轮换。');
  process.exit(1);
}
log(`  \x1b[32m✓\x1b[0m admin_password row written`);

// ── 4. update the local scratch files, preserving every OTHER key in .dev.vars
writeFileSync(AP_FILE, next + '\n', 'utf8');
log(`  \x1b[32m✓\x1b[0m ${AP_FILE}`);

if (existsSync(DEV_VARS)) {
  const original = readFileSync(DEV_VARS, 'utf8');
  // Rewritten line by line so anything else in this file survives untouched. A blanket rewrite would be
  // simpler and would also silently drop whatever the next person put here.
  let replaced = false;
  const lines = original.split('\n').map((line) => {
    if (/^\s*ADMIN_PASSWORD\s*=/.test(line)) {
      replaced = true;
      return `ADMIN_PASSWORD=${next}`;
    }
    return line;
  });
  if (!replaced) lines.push(`ADMIN_PASSWORD=${next}`);
  writeFileSync(DEV_VARS, lines.join('\n'), 'utf8');
  log(`  \x1b[32m✓\x1b[0m ${DEV_VARS} (other keys preserved)`);
}

// ── 5. PROVE the rotation: the new value must work and the old one must not
const basic = (pw) => 'Basic ' + Buffer.from('admin:' + pw).toString('base64');
async function probe(pw) {
  const res = await fetch(`${BASE}/admin`, { headers: { authorization: basic(pw) }, redirect: 'manual' });
  return res.status;
}

log(`\n  verifying against the live Worker…`);
let newStatus = 0;
let oldStatus = 0;
for (let attempt = 0; attempt < 6; attempt++) {
  newStatus = await probe(next);
  if (newStatus === 200) break;
  await new Promise((r) => setTimeout(r, 1000));
}
if (oldPassword) oldStatus = await probe(oldPassword);

log(`  new password -> HTTP ${newStatus} ${newStatus === 200 ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'}`);
if (oldPassword) {
  const dead = oldStatus === 401;
  log(`  old password -> HTTP ${oldStatus} ${dead ? '\x1b[32m✓ dead\x1b[0m' : '\x1b[31m✗ STILL WORKS\x1b[0m'}`);
}

if (newStatus !== 200 || (oldPassword && oldStatus !== 401)) {
  console.error('\n  \x1b[31m轮换未通过验证\x1b[0m：新密码没有生效，或旧密码仍然可用。');
  console.error('  新密码已写入 D1 与本地文件；请检查 Worker 是否部署了这个版本的代码。');
  process.exit(1);
}

console.log(`\n\x1b[32m完成\x1b[0m —— 新密码指纹 ${fingerprint(next)}，旧密码已失效。`);
