// Refuse to deploy while the config still holds placeholders.
//
// WHY THIS IS A GUARD AND NOT A COMMENT.
//
// `database_id` is an identifier, not a credential — it names which D1 database to bind, and without the
// account's API token it grants access to nothing. So committing a real one is not a leak, which is why
// earlier revisions did exactly that. The problem is the OPPOSITE: a fresh clone carrying someone else's
// real id deploys successfully and writes to a database the operator does not own. Everything looks
// healthy — the console loads, calls are logged — and the data is simply in the wrong place.
//
// A placeholder fails loudly instead, but only if something checks for it. Wrangler does not: it accepts
// any non-empty string and fails later, at the point where the binding is first used.
//
// IT CHECKS THE CONFIG THAT IS ACTUALLY BEING DEPLOYED, which is the part that used to be wrong. The guard
// read `wrangler.toml` unconditionally, so a deployment driven by `wrangler.local.toml` was checked against
// a file it was not using — the guard could pass while the real config held a placeholder, or refuse while
// the real config was fine.
//
// Usage:
//   node scripts/check-deploy.mjs                          # wrangler.toml
//   node scripts/check-deploy.mjs --config wrangler.local.toml
import { readFileSync, existsSync } from 'node:fs';

/** `--config <path>`, mirroring wrangler's own flag so the two cannot disagree. */
function configPath() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--config');
  if (at >= 0 && args[at + 1]) return args[at + 1];
  const inline = args.find((a) => a.startsWith('--config='));
  if (inline) return inline.slice('--config='.length);
  return 'wrangler.toml';
}

const CONFIG = configPath();

/** Values that mean "you have not filled this in". */
const PLACEHOLDERS = [
  'REPLACE_WITH_YOUR_D1_DATABASE_ID',
  'YOUR-D1-DATABASE-UUID-HERE',
  'YOUR_DATABASE_ID',
];

/**
 * The id this repository ships with.
 *
 * IT IS COMMITTED ON PURPOSE, because Workers Builds reads `wrangler.toml` when it deploys: a placeholder
 * there yields a Worker that builds, boots, serves the login page and writes nowhere. So the guard no
 * longer treats "a real id" as the failure — it treats "THIS real id" as a warning, because that is the
 * case a fork actually hits: someone clones this, deploys, and silently writes into the upstream owner's
 * database.
 */
const UPSTREAM_DATABASE_ID = 'a4f06bef-1a6e-4a9b-8442-5d89ce8e3c0e';

const problems = [];
const warnings = [];

if (!existsSync(CONFIG)) {
  problems.push(`没有找到 ${CONFIG}。复制 wrangler.toml.example 并填入你自己的值。`);
} else {
  const text = readFileSync(CONFIG, 'utf8');

  for (const placeholder of PLACEHOLDERS) {
    if (text.includes(placeholder)) {
      problems.push(
        `database_id 还是占位符（${placeholder}）。先运行 \`npx wrangler d1 create cloud-ds-qq-bot\`，` +
          `把输出里的 UUID 填进 ${CONFIG} 的 [[d1_databases]]。`,
      );
      break;
    }
  }

  // An empty or obviously-wrong id is the same failure with a different spelling.
  const match = text.match(/^\s*database_id\s*=\s*"([^"]*)"/m);
  const id = match ? match[1].trim() : '';

  if (match && id === '') {
    problems.push('database_id 是空字符串。');
  }
  if (id && !/^[0-9a-f-]{36}$/i.test(id) && !PLACEHOLDERS.includes(id)) {
    problems.push(`database_id「${id}」看起来不像 UUID（应为 36 位十六进制与连字符）。`);
  }
  if (id === UPSTREAM_DATABASE_ID) {
    warnings.push(
      'database_id 是本仓库自带的那个数据库。如果你是在自己的账号上部署，请先运行 ' +
        '`npx wrangler d1 create cloud-ds-qq-bot` 并换成你自己的 UUID —— 否则数据会写进上游所有者的库里。',
    );
  }

  // The Worker name is an identity, not a secret, but a stale one silently deploys over the wrong
  // Worker — which looks like "my changes did not take effect". Workers Builds fails outright on a
  // mismatch, so this is worth catching locally too.
  const nameMatch = text.match(/^\s*name\s*=\s*"([^"]*)"/m);
  if (!nameMatch || !nameMatch[1].trim()) {
    problems.push('缺少 Worker 的 `name`。');
  }
}

if (problems.length > 0) {
  console.error('\n\x1b[31m部署前检查未通过：\x1b[0m\n');
  for (const p of problems) console.error(`  • ${p}`);
  console.error('\n  这些不是风格问题：占位符会让部署成功但写进错误的数据库。\n');
  process.exit(1);
}

if (warnings.length > 0) {
  console.warn('\n\x1b[33m提醒：\x1b[0m\n');
  for (const w of warnings) console.warn(`  • ${w}`);
  console.warn('');
}

console.log(`\x1b[32m部署前检查通过\x1b[0m — ${CONFIG} 的 database_id 是可用的 UUID。`);
