import type * as Redacted from 'effect/Redacted'

import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'

import {debug} from '@actions/core'
import * as Arr from 'effect/Array'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import {pipe} from 'effect/Function'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'

import {errorMessage} from '@/common/errors.js'
import {secret} from '@/common/inputs.js'
import {execFileAsync, hasCode, logVerbatim} from '@/common/utils.js'

export const CLOUDFLARE_API_TOKEN = 'CLOUDFLARE_API_TOKEN'
export const CLOUDFLARE_ACCOUNT_ID = 'CLOUDFLARE_ACCOUNT_ID'

/**
 * Wrangler appends one JSON object per line to this file for each event it
 * reports.
 */
export const WRANGLER_OUTPUT_FILE_PATH = 'WRANGLER_OUTPUT_FILE_PATH'

export const PREFIX = `Wrangler:`

/**
 * A safety net, not the expected duration: the documented job
 * `timeout-minutes` is 15, so this only ends an upload on a job with no
 * timeout of its own, where wrangler would otherwise run for GitHub's 6 hours.
 */
const WRANGLER_TIMEOUT_MINUTES = 30

/**
 * The most wrangler may write to stdout, and to stderr, before it is stopped.
 * Node's default is 1 MiB, which a build with many warnings can pass; 64 MiB
 * is far beyond any real output and still bounds this process's memory.
 */
const WRANGLER_OUTPUT_SIZE_MAX = 67_108_864

export const WranglerTimeout = Context.Reference<Duration.Duration>(
  'github-actions-cloudflare-pages/common/cloudflare/wrangler/WranglerTimeout',
  {defaultValue: () => Duration.minutes(WRANGLER_TIMEOUT_MINUTES)}
)

// oxlint-disable-next-line unicorn/throw-new-error
class WranglerError extends Schema.TaggedError<
  WranglerError,
  {readonly brand: unique symbol}
>()('WranglerError', {
  message: Schema.String,
  cause: Schema.Defect()
}) {
  /**
   * Wrangler's own stderr is the message when it failed and wrote one: the
   * `Error` message only prepends the command line. Any other rejection (a
   * spawn failure, too much output) carries no stderr.
   */
  static readonly from = (cause: unknown): WranglerError => {
    if (hasCode(cause, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
      return new WranglerError({
        message: `${PREFIX} stopped after writing more than ${WRANGLER_OUTPUT_SIZE_MAX} bytes of output`,
        cause
      })
    }
    if (
      Predicate.hasProperty(cause, 'stderr') &&
      Predicate.isString(cause.stderr) &&
      cause.stderr !== ''
    ) {
      return new WranglerError({message: cause.stderr, cause})
    }
    if (cause instanceof Error) {
      return new WranglerError({message: errorMessage(cause), cause})
    }
    return new WranglerError({message: `${PREFIX} unknown error`, cause})
  }
}

/**
 * Wrangler ran for `WranglerTimeout` and was stopped. Its own tag, because it
 * says nothing about what was deployed by then: `runDeploy` looks.
 */
// oxlint-disable-next-line unicorn/throw-new-error
class WranglerTimeoutError extends Schema.TaggedError<
  WranglerTimeoutError,
  {readonly brand: unique symbol}
>()('WranglerTimeoutError', {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

export const wranglerEntry = <A>(
  output: string,
  decode: (line: string) => Option.Option<A>
): A | undefined =>
  pipe(
    output.split(/\r?\n/),
    // Not `findFirst(decode)`: a decoder reads the index as its options.
    Arr.findFirst(line => decode(line)),
    Option.getOrUndefined
  )

const outputDirectory = Effect.acquireRelease(
  Effect.tryPromise({
    try: () =>
      mkdtemp(
        path.join(process.env.RUNNER_TEMP || tmpdir(), 'wrangler-output-')
      ),
    catch: WranglerError.from
  }),
  directory =>
    Effect.tryPromise({
      try: () => rm(directory, {recursive: true, force: true}),
      catch: WranglerError.from
    }).pipe(
      // A leftover directory under `RUNNER_TEMP` is nothing a user can act
      // on, so the reason goes to the debug log rather than an annotation.
      Effect.catch(error =>
        Effect.sync(() => {
          debug(`${PREFIX} could not remove ${directory}: ${error.message}`)
        })
      )
    )
)

/**
 * The child's environment. The credentials are scoped to the wrangler child
 * process, never assigned onto the global `process.env`, where the Cloudflare
 * API token would sit in plaintext for everything else in this process to
 * read. `npx` installs wrangler in this same environment, so lifecycle
 * scripts are off: a compromised dependency's `postinstall` would otherwise
 * run with the token.
 */
const runWranglerEnvironment = (
  apiToken: Redacted.Redacted<string>,
  accountId: string,
  outputFile: string
): NodeJS.ProcessEnv => ({
  ...process.env,
  [CLOUDFLARE_API_TOKEN]: secret(apiToken),
  [CLOUDFLARE_ACCOUNT_ID]: accountId,
  [WRANGLER_OUTPUT_FILE_PATH]: outputFile,
  npm_config_ignore_scripts: 'true'
})

const runWranglerOutput = (
  outputFile: string
): Effect.Effect<string, WranglerError> =>
  // A missing file is the one tolerated failure: an old wrangler writes
  // none. Anything else (unreadable, a directory) is reported.
  Effect.tryPromise({
    try: () => readFile(outputFile, 'utf8'),
    catch: WranglerError.from
  }).pipe(
    Effect.catch(error =>
      hasCode(error.cause, 'ENOENT') ? Effect.succeed('') : Effect.fail(error)
    )
  )

export type WranglerOptions = {
  wranglerVersion: string
  apiToken: Redacted.Redacted<string>
  accountId: string
  workingDirectory: string
}

/**
 * Logs what a wrangler that failed or was stopped wrote, which no output or
 * comment shows then. A failed run's stderr is already its error's message,
 * so only a stopped run's is logged. Output past the size limit is what
 * stopped the run, and is too much for the log.
 */
const runWranglerProcessLog = (error: unknown): void => {
  if (hasCode(error, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
    return
  }
  const written = (stream: 'stdout' | 'stderr') =>
    Predicate.hasProperty(error, stream) && Predicate.isString(error[stream])
      ? error[stream]
      : ''
  const stdout = written('stdout')
  if (stdout !== '') {
    logVerbatim(stdout)
  }
  const stderr = written('stderr')
  if (error instanceof Error && error.name === 'AbortError' && stderr !== '') {
    logVerbatim(stderr)
  }
}

const runWranglerProcess = Effect.fn('runWranglerProcess')(function* (
  commandArguments: ReadonlyArray<string>,
  {wranglerVersion, apiToken, accountId, workingDirectory}: WranglerOptions,
  outputFile: string
) {
  const wranglerTimeout = yield* WranglerTimeout
  let running: ReturnType<typeof execFileAsync> | undefined

  // Not wrangler's programmatic API: at 8 MB+ it can't be tree-shaken.
  return yield* Effect.tryPromise({
    try: signal => {
      running = execFileAsync(
        'npx',
        [`wrangler@${wranglerVersion}`, ...commandArguments],
        {
          env: runWranglerEnvironment(apiToken, accountId, outputFile),
          cwd: workingDirectory,
          maxBuffer: WRANGLER_OUTPUT_SIZE_MAX,
          signal
        }
      ).catch((error: unknown) => {
        // On the promise, not the effect: an interrupt or the timeout stops
        // waiting for the effect, but `onInterrupt` still waits for this.
        runWranglerProcessLog(error)
        throw error
      })
      return running
    },
    catch: WranglerError.from
  }).pipe(
    // An interrupt aborts `signal` but doesn't wait: until wrangler has ended
    // it may still upload, and still write what it deployed.
    Effect.onInterrupt(() =>
      Effect.promise(() => Promise.allSettled([running]))
    ),
    Effect.timeout(wranglerTimeout),
    Effect.catchTag(
      'TimeoutError',
      cause =>
        new WranglerTimeoutError({
          message: `${PREFIX} timed out after ${Duration.format(wranglerTimeout)}`,
          cause
        })
    )
  )
})

/**
 * Runs a wrangler command with `npx`, returning its stdout and the entry of
 * its output file that `decode` accepts, `undefined` when it wrote none.
 * `onEntry` gets that entry however wrangler ended. A cancelled run has no
 * other way to learn what was deployed, so nothing interrupts the steps
 * between wrangler's end and that call.
 */
export const runWrangler = Effect.fn('runWrangler')(function* <A>(
  commandArguments: ReadonlyArray<string>,
  options: WranglerOptions,
  {
    decode,
    onEntry
  }: {
    decode: (line: string) => Option.Option<A>
    onEntry: (entry: A) => void
  }
) {
  assert.ok(options.wranglerVersion.length > 0)
  assert.ok(commandArguments.length > 0)

  const outputFile = path.join(yield* outputDirectory, 'output.jsonl')
  // The child resolves the path from its own `cwd`, so it must be absolute.
  assert.ok(path.isAbsolute(outputFile))

  const [ended, read] = yield* Effect.uninterruptibleMask(restore =>
    Effect.gen(function* () {
      const processExit = yield* Effect.exit(
        restore(runWranglerProcess(commandArguments, options, outputFile))
      )
      const entryExit = yield* runWranglerOutput(outputFile).pipe(
        Effect.map(output => wranglerEntry(output, decode)),
        Effect.exit
      )
      if (Exit.isSuccess(entryExit) && entryExit.value !== undefined) {
        onEntry(entryExit.value)
      }
      return [processExit, entryExit] as const
    })
  )
  const {stdout, stderr} = yield* ended

  // Wrangler's warnings go to stderr, which a successful run otherwise drops.
  if (stderr !== '') {
    logVerbatim(stderr)
  }

  const entry = yield* read

  return {stdout, entry}
}, Effect.scoped)
