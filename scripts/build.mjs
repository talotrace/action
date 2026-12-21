import { build } from 'esbuild';

const sharedOptions = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: false,
  minify: false,
  treeShaking: true,
  legalComments: 'none',
  banner: {
    js: [
      '// Bundled by esbuild for GitHub Actions node24 runtime. Do not edit directly.',
      "import { createRequire as __createRequire } from 'node:module';",
      'const require = __createRequire(import.meta.url);',
    ].join('\n'),
  },
};

await Promise.all([
  build({
    ...sharedOptions,
    entryPoints: ['src/main.ts'],
    outfile: 'dist/main.js',
  }),
  build({
    ...sharedOptions,
    entryPoints: ['src/post.ts'],
    outfile: 'dist/post.js',
  }),
]);
