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

const problems = [];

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
  if (match && match[1].trim() === '') {
    problems.push('database_id 是空字符串。');
  }
  if (match && match[1] && !/^[0-9a-f-]{36}$/i.test(match[1].trim()) && !PLACEHOLDERS.includes(match[1].trim())) {
    problems.push(`database_id「${match[1]}」看起来不像 UUID（应为 36 位十六进制与连字符）。`);
  }

  // The Worker name is an identity, not a secret, but a stale one silently deploys over the wrong
  // Worker — which looks like "my changes did not take effect".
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

console.log(`\x1b[32m部署前检查通过\x1b[0m — ${CONFIG} 里没有残留占位符。`);
