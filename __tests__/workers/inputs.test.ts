import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {beforeEach, describe, expect, vi} from 'vitest'

import {errorMessage} from '@/common/errors.js'
import {
  INPUT_KEY_CLOUDFLARE_ENVIRONMENT,
  INPUT_KEY_CLOUDFLARE_WORKER_NAME
} from '@/input-keys'
import {stubInputEnv, stubRequiredInputEnv} from '@/tests/helpers/inputs.js'
import {WorkersInputs} from '@/workers/inputs.js'

/** Builds the layer when run, so env stubbed beforehand is picked up. */
const workersInputs = Effect.gen(function* () {
  return yield* WorkersInputs
}).pipe(Effect.provide(WorkersInputs.layer))

describe(WorkersInputs, () => {
  beforeEach(() => {
    vi.unstubAllEnvs()
    stubRequiredInputEnv()
  })

  it.effect(
    'reads cloudflare-environment, with no Worker name by default',
    () =>
      Effect.gen(function* () {
        expect.assertions(2)

        stubInputEnv(INPUT_KEY_CLOUDFLARE_ENVIRONMENT, ' preview ')

        const inputs = yield* workersInputs

        expect(inputs.cloudflareEnvironment).toBe('preview')
        expect(inputs.cloudflareWorkerName).toBeUndefined()
      })
  )

  it.effect('reads cloudflare-worker-name', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      stubInputEnv(INPUT_KEY_CLOUDFLARE_ENVIRONMENT, 'production')
      stubInputEnv(INPUT_KEY_CLOUDFLARE_WORKER_NAME, 'my-worker')

      expect((yield* workersInputs).cloudflareWorkerName).toBe('my-worker')
    })
  )

  it.effect('fails without cloudflare-environment', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      expect(errorMessage(yield* Effect.flip(workersInputs))).toBe(
        'Input required and not supplied: cloudflare-environment'
      )
    })
  )

  it.effect('fails for an unknown cloudflare-environment', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      stubInputEnv(INPUT_KEY_CLOUDFLARE_ENVIRONMENT, 'staging')

      expect(errorMessage(yield* Effect.flip(workersInputs))).toMatch(
        /^Input 'cloudflare-environment' is invalid: /
      )
    })
  )
})
