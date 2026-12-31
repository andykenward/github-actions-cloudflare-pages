import {vi} from 'vitest'

/**
 * Runs `body` on faked timeouts, for an oracle driver that runs the real
 * delete action, whose GitHub deletions wait a second each. Effect sleeps with
 * `setTimeout`, so each pause fires as soon as the run waits on it, and
 * `performance.now()` reads the faked time, from 0. `Date` stays real (the
 * selection compares deployment dates with it), and so does `setImmediate`,
 * which Effect's scheduler and the stand-ins' answers run on.
 */
export const withFakeTimeouts = async <A>(body: () => Promise<A>) => {
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']})
  vi.setTimerTickMode('nextTimerAsync')
  try {
    return await body()
  } finally {
    vi.useRealTimers()
  }
}
