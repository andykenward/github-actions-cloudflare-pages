import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {beforeEach, describe, expect, vi} from 'vitest'

import {errorMessage} from '@/common/errors.js'
import {DeleteInputs} from '@/delete/inputs.js'
import {
  INPUT_KEY_CLOUDFLARE_PRODUCT,
  INPUT_KEY_GITHUB_ENVIRONMENT,
  INPUT_KEY_KEEP_LATEST
} from '@/input-keys'
import {stubInputEnv} from '@/tests/helpers/inputs.js'

/** Builds the layer when run, so env stubbed beforehand is picked up. */
const deleteInputs = Effect.gen(function* () {
  return yield* DeleteInputs
}).pipe(Effect.provide(DeleteInputs.layer))

describe(DeleteInputs, () => {
  beforeEach(() => {
    vi.unstubAllEnvs()
  })

  it.effect('defaults keep-latest to 0 and the rest to none', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      expect(yield* deleteInputs).toStrictEqual({
        keepLatest: 0,
        gitHubEnvironment: undefined,
        cloudflareProduct: undefined
      })
    })
  )

  it.effect('defaults keep-latest to 0 when empty', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      stubInputEnv(INPUT_KEY_KEEP_LATEST, '')

      expect((yield* deleteInputs).keepLatest).toBe(0)
    })
  )

  it.effect(
    'parses keep-latest, github-environment and cloudflare-product',
    () =>
      Effect.gen(function* () {
        expect.assertions(1)

        stubInputEnv(INPUT_KEY_KEEP_LATEST, '3')
        stubInputEnv(INPUT_KEY_GITHUB_ENVIRONMENT)
        stubInputEnv(INPUT_KEY_CLOUDFLARE_PRODUCT, ' workers ')

        expect(yield* deleteInputs).toStrictEqual({
          keepLatest: 3,
          gitHubEnvironment: 'mock-github-environment',
          cloudflareProduct: 'workers'
        })
      })
  )

  it.effect.each(['', '   '])(
    'reads a cloudflare-product of %j as both',
    value =>
      Effect.gen(function* () {
        expect.assertions(1)

        stubInputEnv(INPUT_KEY_CLOUDFLARE_PRODUCT, value)

        expect((yield* deleteInputs).cloudflareProduct).toBeUndefined()
      })
  )

  it.effect('fails for an unknown cloudflare-product', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      stubInputEnv(INPUT_KEY_CLOUDFLARE_PRODUCT, 'Pages')

      expect(errorMessage(yield* Effect.flip(deleteInputs))).toMatch(
        /^Input 'cloudflare-product' is invalid: /u
      )
    })
  )

  it.effect.each([
    {
      value: 'abc',
      expected: 'Expected a string representing a finite number'
    },
    {value: '1.5', expected: 'Expected an integer'},
    // Previously accepted: `deployments.slice(-1)` kept only the oldest.
    {value: '-1', expected: 'Expected a value greater than or equal to 0'},
    // More than one listing can hold.
    {value: '10001', expected: 'Expected a value less than or equal to 10000'}
  ])('fails for a keep-latest of $value', ({value, expected}) =>
    Effect.gen(function* () {
      expect.assertions(1)

      stubInputEnv(INPUT_KEY_KEEP_LATEST, value)

      expect(errorMessage(yield* Effect.flip(deleteInputs))).toBe(
        `Input 'keep-latest' is invalid: ${expected}`
      )
    })
  )
})
