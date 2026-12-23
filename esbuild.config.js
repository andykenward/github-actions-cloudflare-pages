// @ts-check

import * as esbuild from 'esbuild'

/**
 * `@actions/core` imports `@actions/http-client` for `getIDToken` (OIDC), which
 * imports undici's `ProxyAgent`. undici is CommonJS with no `sideEffects` field,
 * so esbuild keeps all ~570 KB of it even though it is never called. Marking it
 * side-effect-free lets tree-shaking drop it; if anything does reference it,
 * esbuild still bundles it.
 * @type {esbuild.Plugin}
 */
const sideEffectFree = {
  name: 'side-effect-free',
  setup(build) {
    build.onResolve({filter: /^(undici|tunnel)$/}, async args => {
      // Skip our own resolve call below.
      if (args.pluginData) {
        return
      }
      const result = await build.resolve(args.path, {
        kind: args.kind,
        resolveDir: args.resolveDir,
        pluginData: true
      })
      return {...result, sideEffects: false}
    })
  }
}

/**
 * @type esbuild.SameShape<esbuild.BuildOptions, esbuild.BuildOptions>
 */
const config = {
  bundle: true,
  format: 'esm',
  keepNames: true,
  target: 'node24',
  platform: 'node',
  sourcemap: true,
  // The maps point at src/ and node_modules instead of embedding them: 95%
  // smaller. Node reads maps only with --enable-source-maps, and maps frames
  // to file and line without the embedded sources.
  sourcesContent: false,
  legalComments: 'external',
  logLevel: 'info',
  minify: false,
  // Shortens local names (37% smaller); keepNames keeps function and class
  // names readable in errors.
  minifyIdentifiers: true,
  minifySyntax: true,
  minifyWhitespace: true,
  external: ['wrangler'],
  treeShaking: true,
  plugins: [sideEffectFree],
  banner: {
    /**
     * Bundled CommonJS calls `require('os')` and the like, which an ES module
     * doesn't have. See https://github.com/evanw/esbuild/issues/1921.
     */
    js: [
      `import { createRequire as topLevelCreateRequire } from 'module';`,
      `const require = topLevelCreateRequire(import.meta.url);`
    ].join('')
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify('production')
  }
}

await esbuild.build({
  ...config,
  entryPoints: ['src/deploy/index.ts'],
  outdir: './dist/deploy'
})

await esbuild.build({
  ...config,
  entryPoints: ['src/delete/index.ts'],
  outdir: './dist/delete'
})

await esbuild.build({
  ...config,
  entryPoints: ['src/workers/index.ts'],
  outdir: './dist/workers'
})
