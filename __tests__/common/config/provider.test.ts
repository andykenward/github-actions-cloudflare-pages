import {getInput} from '@actions/core'
import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {describe, expect, vi} from 'vitest'

import {
  BooleanInput,
  input,
  optionalInput,
  readInputs
} from '@/common/config/provider.js'
import {errorMessage} from '@/common/errors.js'
import {INPUT_KEY_KEEP_LATEST} from '@/input-keys'
import {stubInputEnv} from '@/tests/helpers/inputs.js'

describe(readInputs, () => {
  it.effect('reads the env when it runs, not when it is created', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      const name = readInputs(input('name'))

      stubInputEnv('name', 'late')

      expect(yield* name).toBe('late')
    })
  )
})

describe(input, () => {
  it.effect.each([{key: 'keep-latest'}, {key: 'Mixed-Case key'}])(
    'reads and trims $key as getInput does',
    ({key}) =>
      Effect.gen(function* () {
        expect.assertions(2)

        stubInputEnv(key, '  value  ')

        expect(getInput(key)).toBe('value')
        expect(yield* readInputs(input(key))).toBe('value')
      })
  )

  // Stricter than `getInput(key, {required: true})`, which checks before it
  // trims and so returns '' for a blank value: a blank required input names
  // nothing, so it is as missing as an empty one.
  it.effect.each([
    {supplied: 'empty', value: ''},
    {supplied: 'only whitespace', value: ' \t '}
  ])('fails as missing when $supplied', ({value}) =>
    Effect.gen(function* () {
      expect.assertions(1)

      stubInputEnv('name', value)

      expect(errorMessage(yield* Effect.flip(readInputs(input('name'))))).toBe(
        'Input required and not supplied: name'
      )
    })
  )

  it.effect('keeps hyphens rather than reading the constant-case name', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      stubInputEnv(INPUT_KEY_KEEP_LATEST, '')
      vi.stubEnv('INPUT_KEEP_LATEST', '3')

      const error = yield* Effect.flip(readInputs(input(INPUT_KEY_KEEP_LATEST)))

      expect(errorMessage(error)).toBe(
        'Input required and not supplied: keep-latest'
      )
    })
  )
})

describe(optionalInput, () => {
  it.effect.each([
    {supplied: 'absent', value: undefined, expected: undefined},
    {supplied: 'empty', value: '', expected: undefined},
    // `getInput` trims it to '', which `|| undefined` treated as absent.
    {supplied: 'only whitespace', value: '   ', expected: undefined},
    {supplied: 'a value', value: ' value ', expected: 'value'}
  ])('reads $expected when $supplied', ({value, expected}) =>
    Effect.gen(function* () {
      expect.assertions(1)

      if (value !== undefined) {
        stubInputEnv('optional', value)
      }

      expect(yield* readInputs(optionalInput('optional'))).toBe(expected)
    })
  )
})

describe(BooleanInput, () => {
  // Decoding is covered through `DeployInputs`; this keeps the codec round-trippable.
  it.effect.each([
    {value: true, encoded: 'true'},
    {value: false, encoded: 'false'}
  ])('encodes $value as $encoded', ({value, encoded}) =>
    Effect.gen(function* () {
      expect.assertions(1)

      expect(yield* Schema.encodeEffect(BooleanInput)(value)).toBe(encoded)
    })
  )
})
