import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_FILES = ['action.yml', 'package.json', 'dist/main.js', 'dist/post.js'];

function sha256File(relPath) {
  const buf = fs.readFileSync(path.join(root, relPath));
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) {
    return '';
  }
  return process.argv[idx + 1];
}

const mode = process.argv[2];
if (mode === 'write') {
  const tag = parseArg('--tag');
  const commit = parseArg('--commit');
  const out = parseArg('--out') || 'release-manifest.json';
  if (!tag || !/^[0-9a-f]{40}$/.test(commit)) {
    console.error('usage: node scripts/release-manifest.mjs write --tag vX.Y.Z --commit <40-hex> --out <path>');
    process.exit(2);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const actionYml = fs.readFileSync(path.join(root, 'action.yml'), 'utf8');
  const cliVersion = /cli-version:[\s\S]*?default:\s*'([^']+)'/.exec(actionYml)?.[1] ?? '';
  const files = Object.fromEntries(MANIFEST_FILES.map((rel) => [rel, sha256File(rel)]));
  const manifest = {
    schema_version: 1,
    tag,
    version: pkg.version,
    source_commit: commit,
    default_cli_version: cliVersion,
    files,
  };
  fs.writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`wrote release manifest to ${out}`);
} else if (mode === 'verify') {
  const manifestPath = parseArg('--manifest') || process.argv[3];
  const expectedTag = parseArg('--tag');
  const expectedCommit = parseArg('--commit');
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    console.error('usage: node scripts/release-manifest.mjs verify --manifest <path> [--tag vX.Y.Z] [--commit <40-hex>]');
    process.exit(2);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (expectedTag && manifest.tag !== expectedTag) {
    console.error(`manifest tag mismatch: got ${manifest.tag}, expected ${expectedTag}`);
    process.exit(1);
  }
  if (expectedCommit && manifest.source_commit !== expectedCommit) {
    console.error(`manifest commit mismatch: got ${manifest.source_commit}, expected ${expectedCommit}`);
    process.exit(1);
  }
  for (const rel of MANIFEST_FILES) {
    const actual = sha256File(rel);
    const expected = manifest.files?.[rel];
    if (!expected || actual !== expected) {
      console.error(`sha256 mismatch for ${rel}: got ${actual}, expected ${expected ?? 'missing'}`);
      process.exit(1);
    }
  }
  console.log(`verified release manifest for ${manifest.tag} (${manifest.source_commit})`);
} else {
  console.error('expected subcommand "write" or "verify"');
  process.exit(2);
}
