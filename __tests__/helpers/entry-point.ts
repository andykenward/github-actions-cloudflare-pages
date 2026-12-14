import type * as Core from '@actions/core'
import type {Mock} from 'vitest'

import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {expect, test, vi} from 'vitest'

import {
  INPUT_KEY_CLOUDFLARE_API_TOKEN,
  INPUT_KEY_WORKING_DIRECTORY
} from '@/input-keys'
import {stubInputEnv} from '@/tests/helpers/inputs.js'

// oxlint-disable-next-line unicorn/throw-new-error
class RunError extends Schema.TaggedError<
  RunError,
  {readonly brand: unique symbol}
>()('RunError', {
  message: Schema.String
}) {}

/**
 * What an entry point's stubbed `run` evaluates to. The stub's outcomes
 * needn't be ones the real `run` can produce.
 */
export type StubbedRun = () => Effect.Effect<void, RunError>

/**
 * The entry point runs on import, so import it afresh. `resetModules` also
 * re-creates the `@actions/core` mock, so return the instance it reported to.
 */
export const runEntryPoint = async (
  importEntryPoint: () => Promise<unknown>
): Promise<typeof Core> => {
  vi.resetModules()
  const core = await import('@actions/core')
  await importEntryPoint()
  return core
}

/** How `run`'s outcome reaches the step — the same for every entry point. */
export const testRunOutcomes = (
  runStub: Mock<StubbedRun>,
  importEntryPoint: () => Promise<unknown>
) => {
  test('does not fail the step when run succeeds', async () => {
    expect.assertions(2)

    runStub.mockReturnValue(Effect.void)

    const {setFailed} = await runEntryPoint(importEntryPoint)

    expect(runStub).toHaveBeenCalledTimes(1)
    expect(setFailed).not.toHaveBeenCalled()
  })

  test('fails the step once with the message when run fails', async () => {
    expect.assertions(2)

    runStub.mockReturnValue(Effect.fail(new RunError({message: 'boom'})))

    const {debug, setFailed} = await runEntryPoint(importEntryPoint)

    expect(setFailed).toHaveBeenCalledExactlyOnceWith('boom')
    // The full cause, with its stack, only in the debug log.
    expect(debug).toHaveBeenCalledWith(expect.stringMatching(/boom\n\s+at /))
  })

  test('does not report an interruption as a failure', async () => {
    expect.assertions(1)

    runStub.mockReturnValue(Effect.interrupt)

    const {setFailed} = await runEntryPoint(importEntryPoint)

    expect(setFailed).not.toHaveBeenCalled()
  })
}

/**
 * How an invalid input of `deployConfigShared` reaches the step — the same
 * for every deploy action, because each builds its inputs from it.
 */
export const testDeployInputFailures = (
  runStub: Mock<StubbedRun>,
  importEntryPoint: () => Promise<unknown>
) => {
  test('fails the step naming a missing input, before run starts', async () => {
    expect.assertions(2)

    stubInputEnv(INPUT_KEY_CLOUDFLARE_API_TOKEN, '')

    const {setFailed} = await runEntryPoint(importEntryPoint)

    expect(setFailed).toHaveBeenCalledExactlyOnceWith(
      'Input required and not supplied: cloudflare-api-token'
    )
    expect(runStub).not.toHaveBeenCalled()
  })

  test('fails the step when the working directory does not exist', async () => {
    expect.assertions(2)

    stubInputEnv(INPUT_KEY_WORKING_DIRECTORY, 'does-not-exist')

    const {setFailed} = await runEntryPoint(importEntryPoint)

    expect(setFailed).toHaveBeenCalledExactlyOnceWith(
      "Input 'working-directory' is invalid: Directory not found: does-not-exist"
    )
    expect(runStub).not.toHaveBeenCalled()
  })
}
