import assert from 'node:assert/strict'
import {constants} from 'node:os'

import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'

import {reportFailure} from './errors.js'

/** What the runner sends to cancel a step: the second 7.5 s after the first. */
const CANCEL_SIGNALS = ['SIGINT', 'SIGTERM'] as const

/** A process that a signal ended exits with this plus the signal's number. */
const SIGNAL_EXIT_CODE_BASE = 128

/**
 * Runs an action to completion and fails the step if it failed. `effect` is
 * the action's `run` with its layer already provided, so a missing or invalid
 * input — which fails while the layer is built, before `run` starts — is
 * reported the same way.
 *
 * `runPromiseExit` never rejects, so no failure can go unhandled and exit 0.
 * `runFork` would allow exactly that, and `runMain` lives in
 * `@effect/platform-node`, whose teardown calls `process.exit` and can
 * truncate the buffered workflow commands this action writes to stdout.
 *
 * A cancel interrupts the effect, whose finalizers then have until the runner
 * kills the process, 10 s after its first signal. Node would end at that
 * signal. An interruption is not a failure: nothing is reported for it, but
 * the exit code says that the action didn't finish.
 */
export const runAction = async <E>(
  effect: Effect.Effect<void, E>
): Promise<void> => {
  // A `run` function passed uncalled would otherwise resolve as a success.
  assert.ok(Effect.isEffect(effect))
  const controller = new AbortController()
  const cancel = (signal: (typeof CANCEL_SIGNALS)[number]): void => {
    process.exitCode = SIGNAL_EXIT_CODE_BASE + constants.signals[signal]
    controller.abort()
  }
  for (const signal of CANCEL_SIGNALS) {
    process.on(signal, cancel)
  }
  const exit = await Effect.runPromiseExit(effect, {signal: controller.signal})
  for (const signal of CANCEL_SIGNALS) {
    process.off(signal, cancel)
  }

  if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
    reportFailure(exit.cause)
  }
}
