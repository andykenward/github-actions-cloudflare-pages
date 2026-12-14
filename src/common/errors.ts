import assert from 'node:assert/strict'

import {debug, setFailed} from '@actions/core'
import * as Cause from 'effect/Cause'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as SchemaIssue from 'effect/SchemaIssue'

const formatIssue = SchemaIssue.makeFormatterDefault()

/** Input schemas nest a few transformations deep; a chain longer than this is a bug. */
const ISSUE_DEPTH_MAX = 16

/**
 * Action inputs are always strings, so a type mismatch below the input's
 * `Pointer` means the input was absent — the provider treats an empty string
 * as absent too. Walks through `Encoding` wrappers to the issue beneath.
 */
const isMissing = (issue: SchemaIssue.Issue): boolean => {
  let current = issue
  for (let depth = 0; depth < ISSUE_DEPTH_MAX; depth++) {
    if (current._tag !== 'Encoding') {
      return current._tag === 'InvalidType' || current._tag === 'MissingKey'
    }
    current = current.issue
  }
  return false
}

/**
 * `ConfigError` is not an `Error`, and its own message nests the schema error
 * (`SchemaError(Expected string\n  at ["cloudflare-api-token"])`). Name the
 * input instead, matching `getInput`'s wording for a missing required input.
 */
const configErrorMessage = ({cause}: Config.ConfigError): string => {
  if (!Schema.isSchemaError(cause) || cause.issue._tag !== 'Pointer') {
    return cause.message
  }
  const {path, issue} = cause.issue
  const name = path.map(String).join('.')

  return isMissing(issue)
    ? `Input required and not supplied: ${name}`
    : `Input '${name}' is invalid: ${formatIssue(issue)}`
}

/** A one-line, human-readable description of any thrown or failed value. */
export const errorMessage = (cause: unknown): string => {
  if (cause instanceof Config.ConfigError) {
    return configErrorMessage(cause)
  }
  if (cause instanceof Error) {
    return cause.message
  }
  // A rejected plain object (e.g. a response body) would read `[object Object]`.
  return Predicate.isObject(cause) ? JSON.stringify(cause) : String(cause)
}

/**
 * Fails the step with a concise message. The full cause — stack traces and
 * nested causes — goes to `debug`, which the runner only shows when step debug
 * logging is enabled (`ACTIONS_STEP_DEBUG` / re-run with debug logging).
 */
export const reportFailure = (cause: Cause.Cause<unknown>): void => {
  // `runAction` skips an interrupt-only cause; nothing else may send one.
  assert.ok(!Cause.hasInterruptsOnly(cause))
  debug(Cause.pretty(cause))
  setFailed(errorMessage(Cause.squash(cause)))
}

/**
 * Runs an action's program and fails the step if it failed. `runPromiseExit`
 * never rejects, so there is no floating-rejection path: the previous
 * `void run()` left failures unhandled and exited 0 on a failed deploy.
 * `runFork` would reintroduce that, and `runMain` lives in
 * `@effect/platform-node`, whose teardown calls `process.exit` and can truncate
 * the buffered workflow commands this action writes to stdout.
 *
 * A missing or invalid input fails while the action's layer is built, before
 * its `run` starts, and is reported the same way.
 */
export const runAction = async <A, E>(
  program: Effect.Effect<A, E>
): Promise<void> => {
  const exit = await Effect.runPromiseExit(program)
  // An interrupt-only cause is no failure to report (`reportFailure` asserts it).
  if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
    reportFailure(exit.cause)
  }
}
