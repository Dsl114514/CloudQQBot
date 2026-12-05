/**
 * Resolve the deployment under test — and refuse to guess.
 *
 * WHY THERE IS NO DEFAULT HERE.
 *
 * These scripts used to fall back to a hard-coded host. That is the same class of failure this project
 * keeps fixing elsewhere: a check that reports success against the wrong target. Concretely, a script
 * with a stale default runs happily against the OLD deployment, prints a wall of green, and says nothing
 * about the code you just changed. The green is indistinguishable from a real pass, which makes it worse
 * than a failure.
 *
 * A localhost default is not a safe middle ground either: the `verify*` family is meant to run against a
 * live deployment, so defaulting to localhost turns "I forgot the variable" into "connection refused",
 * which reads like broken code rather than a missing argument.
 *
 * So: the target is always explicit. Missing it is a usage error, and it exits non-zero.
 */

/** Print the requirement and exit non-zero. */
function fail(message) {
  console.error(`\n\x1b[31m${message}\x1b[0m\n`);
  console.error('  例 / example:');
  console.error('    BASE_URL=https://cloud-ds-qq-bot.<your-subdomain>.workers.dev \\');
  console.error('      node scripts/verify.mjs\n');
  process.exit(2);
}

/**
 * The deployment base URL, without a trailing slash.
 *
 * @param {string} [scriptName] Included in the error so the message names the script you ran.
 * @returns {string}
 */
export function requireBase(scriptName = process.argv[1] ?? 'this script') {
  const raw = process.env.BASE_URL;
  if (!raw || !raw.trim()) {
    fail(`${scriptName} 需要 BASE_URL，但它没有设置。`);
  }
  const base = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) {
    fail(`BASE_URL 必须是 http:// 或 https:// 开头的绝对地址，收到的是：${base}`);
  }
  return base;
}

/**
 * A required environment variable, with the same refusal to guess.
 *
 * @param {string} name
 * @param {string} [hint] What the value is and where to get it.
 * @returns {string}
 */
export function requireEnv(name, hint) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    fail(`${process.argv[1] ?? 'this script'} 需要 ${name}，但它没有设置。${hint ? `\n  ${hint}` : ''}`);
  }
  return value.trim();
}
