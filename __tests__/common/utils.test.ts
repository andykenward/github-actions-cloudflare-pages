import {spawnSync} from 'node:child_process'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'

import {info} from '@actions/core'
import {describe, expect, test, vi} from 'vitest'

import {execFileAsync, logVerbatim} from '@/common/utils.js'

vi.mock(import('@actions/core'))

const messages = (): Array<string> =>
  vi.mocked(info).mock.calls.map(([message]) => message)

describe(logVerbatim, () => {
  test('wraps the output in stop-commands with a matching random token', () => {
    expect.assertions(2)

    logVerbatim('::error::injected')

    const token = messages()[0]?.replace('::stop-commands::', '')

    expect(token).toMatch(
      /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/
    )
    expect(messages()).toStrictEqual([
      `::stop-commands::${token}`,
      '::error::injected',
      `::${token}::`
    ])
  })

  test('uses a new token each call', () => {
    expect.assertions(1)

    logVerbatim('a')
    logVerbatim('b')

    expect(messages()[0]).not.toBe(messages()[3])
  })
})

/**
 * Whether `pid` was still running; a failed test leaves nothing behind. One
 * that has ended stays a zombie (`Z`) until its new parent collects it, and
 * can still be signalled.
 */
const killIfRunning = (pid: number): boolean => {
  const {stdout} = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
    encoding: 'utf8'
  })
  const state = stdout.trim()
  if (state === '' || state.startsWith('Z')) {
    return false
  }
  process.kill(pid, 'SIGKILL')
  return true
}

/**
 * Starts `script` in Node under a shell under a shell, as `npx` starts
 * wrangler, and has `abort` stop it once it has written `pid`: its own, or
 * what the script made of it. Returns that and what the promise rejected with.
 */
const abortNested = async (
  script: string,
  abort: (stop: () => void) => void
) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'exec-file-'))
  const pidFile = path.join(directory, 'pid')
  const controller = new AbortController()
  const child = execFileAsync(
    'sh',
    ['-c', `sh -c '"$NODE" -e "$SCRIPT"; true'; true`],
    {
      env: {
        ...process.env,
        NODE: process.execPath,
        SCRIPT: `let {pid} = process; ${script}; require('fs').writeFileSync(process.env.PID_FILE, String(pid)); setInterval(() => {}, 1000)`,
        PID_FILE: pidFile
      },
      cwd: directory,
      maxBuffer: 1024,
      signal: controller.signal
    }
  ).then(
    () => 'resolved',
    (error: unknown) => error
  )
  try {
    const pid = await vi.waitFor(
      async () => {
        const written = Number(await readFile(pidFile, 'utf8'))
        if (written === 0) {
          throw new Error('no pid yet')
        }
        return written
      },
      {timeout: 5000}
    )
    abort(() => {
      controller.abort()
    })
    return {pid, error: await child}
  } finally {
    controller.abort()
    await rm(directory, {recursive: true, force: true})
  }
}

/** Stops, and lets `milliseconds` pass at once: the kill comes after 2000. */
const stopAndPass =
  (milliseconds: number) =>
  (stop: () => void): void => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    try {
      stop()
      vi.advanceTimersByTime(milliseconds)
    } finally {
      vi.useRealTimers()
    }
  }

describe(execFileAsync, () => {
  const OPTIONS = {
    env: process.env,
    cwd: tmpdir(),
    maxBuffer: 1024,
    signal: new AbortController().signal
  }

  test.each([
    {
      title: 'that ends on SIGTERM',
      script: '0',
      abort: (stop: () => void) => {
        stop()
      }
    },
    {
      title: 'that ignores SIGTERM',
      script: "process.on('SIGTERM', () => {})",
      abort: stopAndPass(2000)
    }
  ])(
    'stops a process $title under the shells before it rejects',
    async ({script, abort}) => {
      expect.assertions(2)

      const {pid, error} = await abortNested(script, abort)
      const wasRunning = killIfRunning(pid)

      expect(wasRunning).toBe(false)
      expect(error).toMatchObject({name: 'AbortError'})
    },
    10_000
  )

  test('rejects while a process that left the group holds the output open', async () => {
    expect.assertions(2)

    // As wrangler starts docker, which no signal to the group reaches.
    const {pid, error} = await abortNested(
      "pid = require('child_process').spawn('sleep', ['15'], {detached: true, stdio: 'inherit'}).pid",
      stopAndPass(2100)
    )
    const wasRunning = killIfRunning(pid)

    expect(wasRunning).toBe(true)
    expect(error).toMatchObject({name: 'AbortError'})
  }, 10_000)

  test('rejects when macOS refuses a signal to a group that has ended', async () => {
    expect.assertions(1)

    const kill = process.kill.bind(process)
    const {error} = await abortNested('0', stop => {
      vi.spyOn(process, 'kill')
        .mockImplementationOnce(kill)
        .mockImplementationOnce(() => {
          throw Object.assign(new Error('kill EPERM'), {code: 'EPERM'})
        })
      stopAndPass(2000)(stop)
    })

    expect(error).toMatchObject({name: 'AbortError'})
  })

  test('rejects with the output and exit code of a command that fails', async () => {
    expect.assertions(1)

    await expect(
      execFileAsync('sh', ['-c', 'echo out; echo bad >&2; exit 3'], OPTIONS)
    ).rejects.toMatchObject({
      message: 'Command failed: sh -c echo out; echo bad >&2; exit 3\nbad\n',
      code: 3,
      stdout: 'out\n',
      stderr: 'bad\n'
    })
  })

  test('rejects with what a stopped command wrote', async () => {
    expect.assertions(1)

    const controller = new AbortController()
    const running = execFileAsync(
      'sh',
      ['-c', 'echo out; echo warn >&2; sleep 15'],
      {...OPTIONS, signal: controller.signal}
    )
    // Both lines are written at once; the sleep is what gets stopped.
    setTimeout(() => {
      controller.abort()
    }, 500)

    await expect(running).rejects.toMatchObject({
      name: 'AbortError',
      stdout: 'out\n',
      stderr: 'warn\n'
    })
  }, 10_000)

  test('stops a command that writes more than maxBuffer', async () => {
    expect.assertions(1)

    await expect(
      execFileAsync(
        'sh',
        ['-c', 'while :; do echo xxxxxxxxxxxxxxxx; done'],
        OPTIONS
      )
    ).rejects.toMatchObject({code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'})
  })

  test('rejects when the command does not exist', async () => {
    expect.assertions(1)

    await expect(
      execFileAsync('no-such-command', [], OPTIONS)
    ).rejects.toMatchObject({code: 'ENOENT'})
  })

  test('starts nothing when already aborted', async () => {
    expect.assertions(1)

    await expect(
      execFileAsync('no-such-command', [], {
        ...OPTIONS,
        signal: AbortSignal.abort()
      })
    ).rejects.toMatchObject({name: 'AbortError'})
  })
})
