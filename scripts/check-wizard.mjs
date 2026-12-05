// Static structural validation of the deployment wizard.
//
// The wizard opens browsers and blocks on human input, so it cannot be run end to end
// here. What CAN be checked is that its structure is coherent: the declared stage count
// matches the stages actually written, and every value it asks for is actually consumed
// somewhere (an asked-but-unused value is a silent dead end).
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../scripts/setup-wizard.sh', import.meta.url), 'utf8');
const lines = src.split('\n');

let failures = 0;
const check = (ok, label, detail = '') => {
  console.log(`  ${ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${label}${detail ? `  \x1b[2m${detail}\x1b[0m` : ''}`);
  if (!ok) failures++;
};

console.log('\n\x1b[1mWizard structural checks\x1b[0m');

// 1. Declared stage count must match reality, or the progress display lies.
//
// Take the LAST match: the library itself contains `TOTAL_STAGES=0` as an initialiser
// above the STAGES marker, so the first match is always 0 and would report a false
// failure. The author's assignment is the one that comes later.
const allDeclared = [...src.matchAll(/TOTAL_STAGES=(\d+)/g)].map((m) => Number(m[1]));
const declared = allDeclared.at(-1) ?? 0;
const stageCalls = lines.filter((l) => /^\s*stage "/.test(l)).length;
check(declared === stageCalls, 'TOTAL_STAGES matches the stages written', `declared ${declared}, found ${stageCalls}`);
check(allDeclared.length >= 2, 'authored assignment found below the library initialiser', `${allDeclared.join(' then ')}`);

// 2. Every value the wizard asks for must be consumed later.
const asked = [...src.matchAll(/^\s*ask(?:_secret)? (\w+) /gm)].map((m) => m[1]);
const uniqueAsked = [...new Set(asked)];
console.log(`\n  \x1b[1mvalues captured\x1b[0m (${uniqueAsked.length})`);
for (const key of uniqueAsked) {
  // Count uses beyond the ask line itself.
  const uses = lines.filter((l) => l.includes(`$${key}`) && !/^\s*ask(?:_secret)? /.test(l)).length;
  check(uses > 0, `${key} is consumed`, `${uses} use(s)`);
}

// 3. Generated secrets must reach both the Worker and the local dev file.
console.log('\n  \x1b[1msecret plumbing\x1b[0m');
for (const name of ['ACCESS_KEY', 'ADMIN_PASSWORD', 'DEEPSEEK_SESSION_TOKEN', 'QQ_APP_ID', 'QQ_APP_SECRET']) {
  const toWorker = src.includes(`set_worker_secret ${name}`);
  const toEnv = src.includes(`write_env ${name}`);
  check(toWorker, `${name} pushed to Worker secrets`);
  check(toEnv, `${name} persisted to .env`);
}

// 4. The two files that must never be committed are ignored.
console.log('\n  \x1b[1mcredential hygiene\x1b[0m');
const ignore = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
for (const entry of ['.env', '.dev.vars']) {
  check(ignore.includes(entry), `${entry} is git-ignored`);
}
const attrs = readFileSync(new URL('../.gitattributes', import.meta.url), 'utf8');
check(/\*\.sh text eol=lf/.test(attrs), 'shell scripts pinned to LF (CRLF would break Git Bash)');

// 5. The wizard must not depend on `set -u` interacting with the template's array tests.
check(!/^set -euo pipefail/m.test(src), 'does not use set -u with the template array checks');

// 6. Irreversible actions must be gated.
check(/confirm "Continue anyway\?"/.test(src), 'paid-plan override requires confirmation');
check(/pause "Press Enter to run 'npx wrangler deploy'"/.test(src), 'deploy is behind a pause');

console.log(`\n\x1b[1m${failures === 0 ? 'all structural checks passed' : `${failures} check(s) failed`}\x1b[0m\n`);
process.exit(failures ? 1 : 0);
