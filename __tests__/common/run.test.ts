import {debug, setFailed} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {afterEach, describe, expect, test, vi} from 'vitest'

import {runAction} from '@/common/run.js'

vi.mock(import('@actions/core'))

// oxlint-disable-next-line unicorn/throw-new-error
class RunError extends Schema.TaggedError<
  RunError,
  {readonly brand: unique symbol}
>()('RunError', {
  message: Schema.String
}) {}

describe(runAction, () => {
  const {exitCode} = process
  afterEach(() => {
    process.exitCode = exitCode
  })

  test.each([
    {signal: 'SIGINT', code: 130},
    {signal: 'SIGTERM', code: 143}
  ] as const)(
    'interrupts the effect on $signal, waits for its finalizers and exits $code',
    async ({signal, code}) => {
      expect.assertions(4)

      const listenerCount = process.listenerCount(signal)
      const finalized = vi.fn<() => void>()
      await runAction(
        Effect.sync(() => {
          setImmediate(() => process.emit(signal, signal))
        }).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sleep('20 millis').pipe(
              Effect.andThen(Effect.sync(finalized))
            )
          )
        )
      )

      expect(finalized).toHaveBeenCalledTimes(1)
      expect(process.exitCode).toBe(code)
      expect(setFailed).not.toHaveBeenCalled()
      expect(process.listenerCount(signal)).toBe(listenerCount)
    }
  )

  // Without a listener, the runner's second signal would end Node mid-record.
  test('survives SIGTERM while the finalizers of a SIGINT run', async () => {
    expect.assertions(2)

    const listenerCount = process.listenerCount('SIGTERM')
    const listening: Array<number> = []
    await runAction(
      Effect.sync(() => {
        setImmediate(() => process.emit('SIGINT', 'SIGINT'))
      }).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sleep('10 millis').pipe(
            Effect.andThen(
              Effect.sync(() => {
                listening.push(process.listenerCount('SIGTERM'))
                process.emit('SIGTERM', 'SIGTERM')
              })
            ),
            Effect.andThen(Effect.sleep('10 millis')),
            Effect.andThen(
              Effect.sync(() => {
                listening.push(process.listenerCount('SIGTERM'))
              })
            )
          )
        )
      )
    )

    expect(listening).toStrictEqual([listenerCount + 1, listenerCount + 1])
    expect(setFailed).not.toHaveBeenCalled()
  })

  test('does not fail the step when the effect succeeds', async () => {
    expect.assertions(1)

    await runAction(Effect.void)

    expect(setFailed).not.toHaveBeenCalled()
  })

  test('fails the step once with the message of a typed failure', async () => {
    expect.assertions(2)

    await runAction(Effect.fail(new RunError({message: 'boom'})))

    expect(setFailed).toHaveBeenCalledExactlyOnceWith('boom')
    // The full cause, with its stack, only in the debug log.
    expect(debug).toHaveBeenCalledWith(expect.stringMatching(/boom\n\s+at /))
  })

  test('fails the step with the message of a defect', async () => {
    expect.assertions(1)

    await runAction(Effect.die(new Error('invariant broken')))

    expect(setFailed).toHaveBeenCalledExactlyOnceWith('invariant broken')
  })

  test('does not report an interruption as a failure', async () => {
    expect.assertions(1)

    await runAction(Effect.interrupt)

    expect(setFailed).not.toHaveBeenCalled()
  })

  test('never rejects', async () => {
    expect.assertions(1)

    await expect(
      runAction(Effect.fail(new RunError({message: 'boom'})))
    ).resolves.toBeUndefined()
  })
})
