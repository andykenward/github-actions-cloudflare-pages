import assert from 'node:assert/strict'

import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'

import {reportFailure} from './errors.js'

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
 * An interruption is not a failure: nothing is reported for it.
 */
export const runAction = async <E>(
  effect: Effect.Effect<void, E>
): Promise<void> => {
  // A `run` function passed uncalled would otherwise resolve as a success.
  assert.ok(Effect.isEffect(effect))
  const exit = await Effect.runPromiseExit(effect)

  if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
    reportFailure(exit.cause)
  }
}
