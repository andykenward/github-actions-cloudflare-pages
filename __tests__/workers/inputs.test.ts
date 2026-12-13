import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {describe, expect} from 'vitest'

import {errorMessage} from '@/common/errors.js'
import {
  INPUT_KEY_CLOUDFLARE_ENVIRONMENT,
  INPUT_KEY_CLOUDFLARE_WORKER_NAME
} from '@/input-keys'
import {stubInputEnv} from '@/tests/helpers/inputs.js'
import {WorkersInputs} from '@/workers/inputs.js'

import packageJson from '../../package.json' with {type: 'json'}

/** Builds the layer when run, so env stubbed beforehand is picked up. */
const workersInputs = Effect.gen(function* () {
  return yield* WorkersInputs
}).pipe(Effect.provide(WorkersInputs.layer))

describe(WorkersInputs, () => {
  it.effect('returns the defaults for the optional inputs', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      expect(yield* workersInputs).toStrictEqual({
        cloudflareAccountId: 'mock-cloudflare-account-id',
        cloudflareEnvironment: 'preview',
        cloudflareWorkerName: undefined,
        gitHubEnvironment: 'mock-github-environment',
        workingDirectory: '.',
        branch: undefined,
        pullRequestNumber: undefined,
        wranglerVersion: packageJson.devDependencies.wrangler,
        wranglerCommentOutput: true
      })
    })
  )

  it.effect('reads production and the Worker name', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      stubInputEnv(INPUT_KEY_CLOUDFLARE_ENVIRONMENT, ' production ')
      stubInputEnv(INPUT_KEY_CLOUDFLARE_WORKER_NAME, 'my-worker')

      expect(yield* workersInputs).toMatchObject({
        cloudflareEnvironment: 'production',
        cloudflareWorkerName: 'my-worker'
      })
    })
  )

  it.effect('requires cloudflare-environment', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      stubInputEnv(INPUT_KEY_CLOUDFLARE_ENVIRONMENT, '')

      expect(errorMessage(yield* Effect.flip(workersInputs))).toBe(
        'Input required and not supplied: cloudflare-environment'
      )
    })
  )

  it.effect('rejects any other cloudflare-environment', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      stubInputEnv(INPUT_KEY_CLOUDFLARE_ENVIRONMENT, 'staging')

      expect(errorMessage(yield* Effect.flip(workersInputs))).toMatch(
        /^Input 'cloudflare-environment' is invalid: /u
      )
    })
  )
})
