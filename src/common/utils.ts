import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {promisify} from 'node:util'

import {info} from '@actions/core'

/**
 * Logs another tool's output without the runner acting on it: a line in it
 * starting with `::` would otherwise be processed as a workflow command. The
 * end token is random per call, so the output cannot close the block early.
 * @see https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#stopping-and-starting-workflow-commands
 */
export const logVerbatim = (output: string): void => {
  const token = randomUUID()
  info(`::stop-commands::${token}`)
  info(output)
  info(`::${token}::`)
}

/**
 * Throws as an expression, e.g. `value || raise('…')`. For plain synchronous
 * code that an `Effect.try` wraps; inside an Effect, fail with a tagged error.
 */
export const raise = (message: string): never => {
  throw new Error(message)
}

/**
 * `execFile` as a promise. Its own export so tests can replace it
 * (`./__mocks__/utils.ts`) and never run wrangler.
 */
export const execFileAsync = promisify(execFile)
