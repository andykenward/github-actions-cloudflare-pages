import assert from 'node:assert/strict'
import type {ChildProcess} from 'node:child_process'
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'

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

/** Whether `error` is one of Node's, which carry a `code`, with this one. */
export const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && 'code' in error && error.code === code

/**
 * How long a stopped command has to end before it is killed. A cancelled job
 * has 7.5 seconds before the runner's next signal, and still has to record
 * what was deployed.
 */
const KILL_GRACE_MILLISECONDS = 2000

/**
 * How long the killed group has to be gone: the slowest of 240 kills took 36
 * milliseconds. After that, whoever holds the output open has left the group.
 */
const CLOSE_GRACE_MILLISECONDS = 100

/** Signals every process of the group that `child` leads. */
const killGroup = ({pid}: ChildProcess, signal: NodeJS.Signals): void => {
  // Never started, so there is nothing to stop.
  if (pid === undefined) {
    return
  }
  try {
    process.kill(-pid, signal)
  } catch (error) {
    // The whole group has already ended. macOS says `EPERM`, not `ESRCH`, until
    // the last of it has been collected.
    if (!hasCode(error, 'ESRCH') && !hasCode(error, 'EPERM')) {
      throw error
    }
  }
}

/** Collects a stream's chunks, calling `onExceeded` past `sizeMax` bytes. */
const collect = (
  stream: NodeJS.ReadableStream,
  sizeMax: number,
  onExceeded: () => void
): (() => string) => {
  const chunks: Array<Buffer> = []
  let size = 0
  stream.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > sizeMax) {
      onExceeded()
    } else {
      chunks.push(chunk)
    }
  })
  return () => Buffer.concat(chunks).toString()
}

/**
 * Node's `execFile` as a promise, except that stopping it stops every process
 * the command started. `npx` runs wrangler under a shell, and a signal to
 * `npx` alone ends those two and leaves wrangler uploading; so the command
 * leads a process group of its own (`execFile` has no option for that), and
 * the group is signalled. An aborted `signal` rejects once the group has ended;
 * a process that left it, as the docker that wrangler runs does, is not waited
 * for. Its own export so tests can replace it (`./__mocks__/utils.ts`) and
 * never run wrangler.
 */
export const execFileAsync = (
  file: string,
  commandArguments: ReadonlyArray<string>,
  {
    env,
    cwd,
    maxBuffer,
    signal
  }: {
    env: NodeJS.ProcessEnv
    cwd: string
    maxBuffer: number
    signal: AbortSignal
  }
): Promise<{stdout: string; stderr: string}> => {
  assert.ok(file.length > 0)
  assert.ok(maxBuffer > 0)
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(file, commandArguments, {env, cwd, detached: true})
    let stopped: Error | undefined
    let killTimer: NodeJS.Timeout | undefined
    const stop = (reason: Error): void => {
      // The first reason stands: output keeps arriving until the group ends.
      if (stopped) {
        return
      }
      stopped = reason
      killGroup(child, 'SIGTERM')
      killTimer = setTimeout(() => {
        killGroup(child, 'SIGKILL')
        // `close` comes first, unless a process outside the group has these.
        killTimer = setTimeout(() => {
          child.stdout.destroy()
          child.stderr.destroy()
        }, CLOSE_GRACE_MILLISECONDS)
      }, KILL_GRACE_MILLISECONDS)
    }
    const onAbort = (): void => {
      stop(new DOMException('The operation was aborted', 'AbortError'))
    }
    const onExceeded = (): void => {
      const error = new RangeError('maxBuffer length exceeded')
      stop(Object.assign(error, {code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'}))
    }
    signal.addEventListener('abort', onAbort, {once: true})
    const stdout = collect(child.stdout, maxBuffer, onExceeded)
    const stderr = collect(child.stderr, maxBuffer, onExceeded)

    child.once('error', reject)
    // Not `exit`: the output is complete, and its other writers gone, only now.
    child.once('close', code => {
      clearTimeout(killTimer)
      signal.removeEventListener('abort', onAbort)
      if (stopped) {
        reject(stopped)
      } else if (code === 0) {
        resolve({stdout: stdout(), stderr: stderr()})
      } else {
        const command = [file, ...commandArguments].join(' ')
        const output = stderr()
        const error = new Error(`Command failed: ${command}\n${output}`)
        reject(Object.assign(error, {code, stderr: output}))
      }
    })
  })
}
