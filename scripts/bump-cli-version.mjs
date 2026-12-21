import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nextVersion = (process.argv[2] ?? '').trim();

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(nextVersion)) {
  console.error('usage: node scripts/bump-cli-version.mjs <X.Y.Z>');
  process.exit(2);
}

function replaceExactly(relPath, pattern, replacement) {
  const full = path.join(root, relPath);
  const before = fs.readFileSync(full, 'utf8');
  if (!pattern.test(before)) {
    console.error(`pattern did not match in ${relPath}`);
    process.exit(1);
  }
  const after = before.replace(pattern, replacement);
  fs.writeFileSync(full, after, 'utf8');
}

replaceExactly(
  'src/types.ts',
  /export const DEFAULT_CLI_VERSION = '[^']+';/,
  `export const DEFAULT_CLI_VERSION = '${nextVersion}';`,
);
replaceExactly(
  'action.yml',
  /(cli-version:\n\s+description:[^\n]+\n\s+required:\s*false\n\s+default:\s*)'[^']+'/,
  `$1'${nextVersion}'`,
);
replaceExactly(
  'README.md',
  /(\| `cli-version` \| No \| `)[^`]+(` \|)/,
  `$1${nextVersion}$2`,
);

console.log(`bumped default cli-version to ${nextVersion}`);
