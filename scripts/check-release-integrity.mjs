import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fail(message) {
  console.error(`integrity check failed: ${message}`);
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(pkg.version ?? '')) {
  fail(`package.json version "${pkg.version}" must be exact semver (X.Y.Z or X.Y.Z-rc.N)`);
}

const typesSrc = fs.readFileSync(path.join(root, 'src/types.ts'), 'utf8');
const actionYml = fs.readFileSync(path.join(root, 'action.yml'), 'utf8');

const typesCliMatch = /export const DEFAULT_CLI_VERSION = '([^']+)'/.exec(typesSrc);
const actionCliMatch = /cli-version:[\s\S]*?default:\s*'([^']+)'/.exec(actionYml);
if (!typesCliMatch?.[1] || !actionCliMatch?.[1]) {
  fail('could not read DEFAULT_CLI_VERSION from src/types.ts or cli-version default from action.yml');
}
if (typesCliMatch[1] !== actionCliMatch[1]) {
  fail(
    `cli-version drift: src/types.ts has "${typesCliMatch[1]}" but action.yml default has "${actionCliMatch[1]}"`,
  );
}

const typesChannelMatch = /export const DEFAULT_CHANNEL:\s*ChannelName\s*=\s*'([^']+)'/.exec(typesSrc);
const actionChannelMatch = /channel:[\s\S]*?default:\s*'([^']+)'/.exec(actionYml);
if (!typesChannelMatch?.[1] || !actionChannelMatch?.[1]) {
  fail('could not read DEFAULT_CHANNEL from src/types.ts or channel default from action.yml');
}
if (typesChannelMatch[1] !== actionChannelMatch[1]) {
  fail(
    `channel drift: src/types.ts has "${typesChannelMatch[1]}" but action.yml default has "${actionChannelMatch[1]}"`,
  );
}

for (const rel of ['dist/main.js', 'dist/post.js']) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
    fail(`missing or empty bundle: ${rel} (run pnpm build)`);
  }
}

console.log(
  `integrity check passed: version=${pkg.version} default_cli=${typesCliMatch[1]} default_channel=${typesChannelMatch[1]}`,
);
