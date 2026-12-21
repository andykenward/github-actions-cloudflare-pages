// The oracle files: the repository's Vitest config (aliases, setup), limited
// to `*.oracle.ts`, which its own `pnpm test` run doesn't pick up.

import {defineConfig, mergeConfig} from 'vitest/config'

import base from './vitest.config.ts'

export default mergeConfig(
  base,
  defineConfig({test: {include: ['__tests__/**/*.oracle.ts']}})
)
