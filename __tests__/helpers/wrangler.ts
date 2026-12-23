import {appendFile} from 'node:fs/promises'

import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import {vi} from 'vitest'

import type {RecordedDeployment} from '@/common/deployment.js'

import {WRANGLER_OUTPUT_FILE_PATH} from '@/common/cloudflare/wrangler.js'
import {TrackDeployment} from '@/common/deployment.js'
import {execFileAsync} from '@/common/utils.js'

/** The `execFileAsync` options a wrangler mock reads. */
type ExecFileOptions = {env: NodeJS.ProcessEnv}

/**
 * An `execFileAsync` that behaves like wrangler: appends `contents` to
 * `WRANGLER_OUTPUT_FILE_PATH`, then succeeds with `stdout`.
 */
export const wranglerWriting =
  (contents: string, stdout = 'success') =>
  async (
    _file: string,
    _args: ReadonlyArray<string>,
    {env}: ExecFileOptions
  ) => {
    await appendFile(env[WRANGLER_OUTPUT_FILE_PATH] ?? '', contents)
    return {stdout, stderr: ''}
  }

/**
 * An `execFileAsync` that behaves like wrangler: appends a
 * `pages-deploy-detailed` entry to `WRANGLER_OUTPUT_FILE_PATH`, then succeeds.
 * `onOutputFile` receives the file's path.
 */
export const wranglerReporting =
  (deploymentId: string, onOutputFile: (file: string) => void = () => {}) =>
  async (
    file: string,
    args: ReadonlyArray<string>,
    options: ExecFileOptions
  ) => {
    onOutputFile(options.env[WRANGLER_OUTPUT_FILE_PATH] ?? '')
    return wranglerWriting(
      `${JSON.stringify({type: 'pages-deploy-detailed', version: 1, deployment_id: deploymentId})}\n`
    )(file, args, options)
  }

/**
 * An `execFileAsync` that behaves like wrangler cancelled after its upload:
 * once aborted it appends `contents`, and only then ends. `onStart` is called
 * when it starts, `onEnd` when it ends.
 */
export const wranglerCancelled =
  (contents: string, onStart: () => void, onEnd = () => {}) =>
  async (
    file: string,
    args: ReadonlyArray<string>,
    options: ExecFileOptions & {signal: AbortSignal}
  ): Promise<never> => {
    await new Promise<void>(resolve => {
      options.signal.addEventListener('abort', () => {
        resolve()
      })
      onStart()
    })
    await wranglerWriting(contents)(file, args, options)
    onEnd()
    throw new DOMException('The operation was aborted', 'AbortError')
  }

/** Runs `effect` and returns the last way it gave to find its deployment. */
export const tracking = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let tracked: Effect.Effect<RecordedDeployment | undefined, Error> =
      Effect.undefined
    yield* effect.pipe(
      Effect.provideService(TrackDeployment, find => {
        tracked = find
      })
    )
    return {find: tracked}
  })

/**
 * Interrupts `deploy` once wrangler runs, and returns what it then finds;
 * wrangler writes `contents` as it stops. The test file mocks
 * `@/common/utils.js`.
 */
export const interruptedDeploy = <A, E, R>(
  deploy: Effect.Effect<A, E, R>,
  contents = ''
) =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>()
    vi.mocked(execFileAsync).mockImplementationOnce(
      wranglerCancelled(contents, started.resolve)
    )
    const {find} = yield* tracking(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(deploy)
        yield* Effect.promise(() => started.promise)
        yield* Fiber.interrupt(fiber)
      })
    )
    return yield* find
  })
