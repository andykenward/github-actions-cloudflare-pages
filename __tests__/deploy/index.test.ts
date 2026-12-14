import * as Effect from 'effect/Effect'
import {describe, vi} from 'vitest'

import type {StubbedRun} from '@/tests/helpers/entry-point.js'

import {
  testDeployInputFailures,
  testRunOutcomes
} from '@/tests/helpers/entry-point.js'

vi.mock(import('@actions/core'))

/** What the stubbed `run` evaluates to; `DeployLayer` stays real. */
const runStub = vi.hoisted(() => vi.fn<StubbedRun>())

vi.mock(import('@/deploy/main.js'), async importOriginal => ({
  ...(await importOriginal()),
  run: Effect.suspend(runStub) as never
}))

const importEntryPoint = () => import('@/deploy/index.js')

describe('deploy entry point', () => {
  // Registers the shared tests; it isn't setup code.
  // oxlint-disable-next-line vitest/require-hook
  testRunOutcomes(runStub, importEntryPoint)

  // oxlint-disable-next-line vitest/require-hook
  testDeployInputFailures(runStub, importEntryPoint)
})
