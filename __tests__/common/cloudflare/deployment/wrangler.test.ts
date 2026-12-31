import {mkdir, mkdtemp, readdir, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'

import {debug, info} from '@actions/core'
import {it} from '@effect/vitest'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {afterEach, beforeEach, describe, expect, vi} from 'vitest'

import type * as utils from '@/common/utils.js'

import {wranglerPagesDeploy} from '@/common/cloudflare/deployment/wrangler.js'
import {WranglerTimeout} from '@/common/cloudflare/wrangler.js'
import {execFileAsync} from '@/common/utils.js'
import {wranglerOutput} from '@/fixtures/wrangler-workers.js'
import {
  MOCK_ACCOUNT_ID,
  MOCK_DEPLOYMENT_ID,
  MOCK_PROJECT_NAME
} from '@/tests/helpers/api.js'
import {wranglerCancelled, wranglerReporting} from '@/tests/helpers/wrangler.js'

vi.mock(import('@/common/utils.js'))
vi.mock(import('@actions/core'))
vi.mock(import('node:fs/promises'), async importOriginal => {
  const original = await importOriginal()
  return {...original, rm: vi.fn(original.rm)}
})

const DEPLOY_ARGS = {
  wranglerVersion: '4.0.0',
  apiToken: Redacted.make('mock-cloudflare-api-token'),
  accountId: MOCK_ACCOUNT_ID,
  projectName: MOCK_PROJECT_NAME,
  directory: 'mock-directory',
  branch: 'mock-branch',
  commitHash: 'mock-sha',
  workingDirectory: '',
  onEntry: () => {}
}

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('wranglerPagesDeploy', () => {
  /** Stands in for the runner's `RUNNER_TEMP`. */
  let runnerTemp: string

  beforeEach(async () => {
    runnerTemp = await mkdtemp(path.join(tmpdir(), 'runner-temp-'))
  })

  afterEach(async () => {
    vi.mocked(execFileAsync).mockReset()
    await rm(runnerTemp, {recursive: true, force: true})
  })

  it.effect(
    'points wrangler at an output file under RUNNER_TEMP, then removes it',
    () => {
      vi.stubEnv('RUNNER_TEMP', runnerTemp)

      return Effect.gen(function* () {
        expect.assertions(3)

        let outputFile = ''
        vi.mocked(execFileAsync).mockImplementationOnce(
          wranglerReporting(MOCK_DEPLOYMENT_ID, file => {
            outputFile = file
          })
        )

        const result = yield* wranglerPagesDeploy(DEPLOY_ARGS)

        expect(result).toStrictEqual({
          stdout: 'success',
          deploymentId: MOCK_DEPLOYMENT_ID
        })
        expect(path.relative(runnerTemp, outputFile)).toMatch(
          /^wrangler-output-[^/]+\/output\.jsonl$/
        )
        expect(yield* Effect.promise(() => readdir(runnerTemp))).toStrictEqual(
          []
        )
      })
    }
  )

  it.effect('logs wrangler stderr, which carries its warnings', () => {
    vi.stubEnv('RUNNER_TEMP', runnerTemp)

    return Effect.gen(function* () {
      expect.assertions(2)

      const stderr = '▲ [WARNING] Invalid _redirects line: /a /b 999'
      vi.mocked(execFileAsync).mockResolvedValueOnce({
        stdout: 'success',
        stderr
      })

      const result = yield* wranglerPagesDeploy(DEPLOY_ARGS)

      expect(result.stdout).toBe('success')
      // Verbatim, between `stop-commands` markers, not as an annotation.
      expect(info).toHaveBeenCalledWith(stderr)
    })
  })

  it.live('accepts more output than the 1 MiB Node allows by default', () => {
    vi.stubEnv('RUNNER_TEMP', runnerTemp)

    return Effect.gen(function* () {
      expect.assertions(2)

      const {execFileAsync: execFileAsyncReal} = yield* Effect.promise(() =>
        vi.importActual<typeof utils>('@/common/utils.js')
      )
      const size = 2 * 1024 * 1024
      // A real child process, run with the options wrangler gets.
      vi.mocked(execFileAsync).mockImplementationOnce((_file, _args, options) =>
        execFileAsyncReal(
          process.execPath,
          [
            '-e',
            `const output = 'x'.repeat(${size}); process.stdout.write(output); process.stderr.write(output)`
          ],
          {...options, cwd: runnerTemp}
        )
      )

      const {stdout} = yield* wranglerPagesDeploy(DEPLOY_ARGS)

      expect(stdout).toHaveLength(size)
      expect(info).toHaveBeenCalledWith('x'.repeat(size))
    })
  })

  it.live('when interrupted, waits for wrangler to end, then reports', () => {
    vi.stubEnv('RUNNER_TEMP', runnerTemp)

    return Effect.gen(function* () {
      expect.assertions(1)

      const started = Promise.withResolvers<void>()
      const entry = {
        type: 'pages-deploy-detailed',
        deployment_id: MOCK_DEPLOYMENT_ID
      }
      const events: Array<unknown> = []
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerCancelled(wranglerOutput(entry), started.resolve, () => {
          events.push('ended')
        })
      )

      const fiber = yield* Effect.forkChild(
        wranglerPagesDeploy({
          ...DEPLOY_ARGS,
          onEntry: reported => {
            events.push(reported)
          }
        })
      )
      yield* Effect.promise(() => started.promise)
      yield* Fiber.interrupt(fiber)

      expect(events).toStrictEqual(['ended', entry])
    })
  })

  it.effect('fails when the output file cannot be read', () => {
    vi.stubEnv('RUNNER_TEMP', runnerTemp)

    return Effect.gen(function* () {
      expect.assertions(1)

      // A directory where the file should be: `EISDIR` on read, not `ENOENT`.
      vi.mocked(execFileAsync).mockImplementationOnce(
        async (_file, _args, {env}) => {
          await mkdir(env['WRANGLER_OUTPUT_FILE_PATH'] ?? '')
          return {stdout: 'success', stderr: ''}
        }
      )

      const error = yield* Effect.flip(wranglerPagesDeploy(DEPLOY_ARGS))

      expect(error).toMatchObject({
        _tag: 'WranglerError',
        // oxlint-disable-next-line typescript/no-unsafe-assignment
        message: expect.stringContaining('EISDIR')
      })
    })
  })

  it.effect(
    'logs, but succeeds, when the output directory cannot be removed',
    () => {
      vi.stubEnv('RUNNER_TEMP', runnerTemp)

      return Effect.gen(function* () {
        expect.assertions(2)

        vi.mocked(execFileAsync).mockImplementationOnce(
          wranglerReporting(MOCK_DEPLOYMENT_ID)
        )
        vi.mocked(rm).mockRejectedValueOnce(new Error('EBUSY: resource busy'))

        const result = yield* wranglerPagesDeploy(DEPLOY_ARGS)

        expect(result.deploymentId).toBe(MOCK_DEPLOYMENT_ID)
        expect(debug).toHaveBeenCalledWith(
          // oxlint-disable-next-line typescript/no-unsafe-argument
          expect.stringMatching(
            /^Wrangler: could not remove .*: EBUSY: resource busy$/
          )
        )
      })
    }
  )

  it.live('stops wrangler once WranglerTimeout has passed', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      const onEnd = vi.fn<() => void>()
      vi.mocked(execFileAsync).mockImplementationOnce(
        wranglerCancelled('', () => {}, onEnd)
      )

      const error = yield* Effect.flip(wranglerPagesDeploy(DEPLOY_ARGS))

      expect(error).toMatchObject({
        _tag: 'WranglerTimeoutError',
        message: 'Wrangler: timed out after 50ms'
      })
      expect(onEnd).toHaveBeenCalledTimes(1)
    }).pipe(Effect.provide(Layer.succeed(WranglerTimeout, Duration.millis(50))))
  )

  it.effect(
    'logs the stdout of a wrangler that fails, whose stderr is the error',
    () => {
      vi.stubEnv('RUNNER_TEMP', runnerTemp)

      return Effect.gen(function* () {
        expect.assertions(3)

        const stderr = '✘ [ERROR] A request to the Cloudflare API failed.'
        vi.mocked(execFileAsync).mockRejectedValueOnce(
          Object.assign(new Error('Command failed: npx wrangler …'), {
            code: 1,
            stdout: 'Uploading... (3/3)',
            stderr
          })
        )

        const error = yield* Effect.flip(wranglerPagesDeploy(DEPLOY_ARGS))

        expect(error.message).toBe(stderr)
        expect(info).toHaveBeenCalledWith('Uploading... (3/3)')
        expect(info).not.toHaveBeenCalledWith(stderr)
      })
    }
  )

  it.live('logs what wrangler wrote before WranglerTimeout stopped it', () =>
    Effect.gen(function* () {
      expect.assertions(3)

      vi.mocked(execFileAsync).mockImplementationOnce(
        (_file, _args, {signal}) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              reject(
                Object.assign(
                  new DOMException('The operation was aborted', 'AbortError'),
                  {stdout: 'Uploading... (1/3)', stderr: '▲ [WARNING] slow'}
                )
              )
            })
          })
      )

      const error = yield* Effect.flip(wranglerPagesDeploy(DEPLOY_ARGS))

      expect(error._tag).toBe('WranglerTimeoutError')
      expect(info).toHaveBeenCalledWith('Uploading... (1/3)')
      expect(info).toHaveBeenCalledWith('▲ [WARNING] slow')
    }).pipe(Effect.provide(Layer.succeed(WranglerTimeout, Duration.millis(50))))
  )

  it.effect(
    'does not log the output of a wrangler stopped for writing too much',
    () => {
      vi.stubEnv('RUNNER_TEMP', runnerTemp)

      return Effect.gen(function* () {
        expect.assertions(1)

        vi.mocked(execFileAsync).mockRejectedValueOnce(
          Object.assign(new RangeError('maxBuffer length exceeded'), {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            stdout: 'x'.repeat(64),
            stderr: ''
          })
        )

        yield* Effect.flip(wranglerPagesDeploy(DEPLOY_ARGS))

        expect(info).not.toHaveBeenCalledWith('x'.repeat(64))
      })
    }
  )

  it.effect.each([
    {
      // A command that fails: the message prepends the command line.
      title: 'prefers stderr to the command-line message',
      rejection: Object.assign(new Error('Command failed: npx wrangler …'), {
        stderr: '✘ [ERROR] A request to the Cloudflare API failed.'
      }),
      message: '✘ [ERROR] A request to the Cloudflare API failed.'
    },
    {
      title: 'falls back to the Error message when stderr is empty',
      rejection: Object.assign(new Error('Command failed: npx wrangler …'), {
        stderr: ''
      }),
      message: 'Command failed: npx wrangler …'
    },
    {
      title: 'falls back to the Error message when npx is missing',
      rejection: Object.assign(new Error('spawn npx ENOENT'), {code: 'ENOENT'}),
      message: 'spawn npx ENOENT'
    },
    {
      title: 'says so when wrangler was stopped for writing too much',
      rejection: Object.assign(new RangeError('maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      }),
      message:
        'Wrangler: stopped after writing more than 67108864 bytes of output'
    },
    {
      title: 'names an unrecognised rejection',
      rejection: 42,
      message: 'Wrangler: unknown error'
    }
  ])('$title', ({rejection, message}) => {
    vi.stubEnv('RUNNER_TEMP', runnerTemp)

    return Effect.gen(function* () {
      expect.assertions(1)

      vi.mocked(execFileAsync).mockRejectedValueOnce(rejection)

      const error = yield* Effect.flip(wranglerPagesDeploy(DEPLOY_ARGS))

      expect(error).toMatchObject({_tag: 'WranglerError', message})
    })
  })

  it.effect(
    'fails without running wrangler when the output directory cannot be created',
    () => {
      vi.stubEnv('RUNNER_TEMP', path.join(runnerTemp, 'missing'))

      return Effect.gen(function* () {
        expect.assertions(2)

        const error = yield* Effect.flip(wranglerPagesDeploy(DEPLOY_ARGS))

        expect(error).toMatchObject({
          _tag: 'WranglerError',
          // oxlint-disable-next-line typescript/no-unsafe-assignment
          message: expect.stringContaining('ENOENT')
        })
        expect(execFileAsync).not.toHaveBeenCalled()
      })
    }
  )
})
