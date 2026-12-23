import {it} from '@effect/vitest'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import {TestClock} from 'effect/testing'
import {describe, expect} from 'vitest'

import type {RecordedDeployment} from '@/common/deployment.js'

import {trackCreatedDeployment} from '@/common/cloudflare/created.js'
import {tracking} from '@/tests/helpers/wrangler.js'

const DEPLOYMENT: RecordedDeployment = {
  product: 'Cloudflare Pages',
  id: 'id',
  url: 'https://id.pages.dev',
  logUrl: 'https://dash.cloudflare.com/account',
  cloudflare: {id: 'id', accountId: 'account', projectName: 'project'}
}

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('trackCreatedDeployment', () => {
  it.effect('asks again when Cloudflare lists the deployment late', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      yield* TestClock.adjust('1 day')
      const createdOn = new Date(Date.UTC(1970, 0, 2)).toISOString()
      const answers = [
        undefined,
        {createdOn: '1970-01-01T23:59:59.999Z', deployment: DEPLOYMENT},
        {createdOn, deployment: DEPLOYMENT}
      ]
      const {find} = yield* tracking(
        trackCreatedDeployment(Effect.sync(() => answers.shift()))
      )
      const fiber = yield* Effect.forkChild(find)
      yield* TestClock.adjust('2 seconds')

      expect(yield* Fiber.join(fiber)).toStrictEqual(DEPLOYMENT)
      expect(answers).toHaveLength(0)
    })
  )

  it.effect('fails when Cloudflare does not answer in 4 seconds', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      yield* TestClock.adjust('1 day')
      const {find} = yield* tracking(trackCreatedDeployment(Effect.never))
      const fiber = yield* Effect.forkChild(Effect.flip(find))
      yield* TestClock.adjust(Duration.seconds(4))

      expect((yield* Fiber.join(fiber)).message).toBe(
        'Cloudflare gave no answer within 4 seconds.'
      )
    })
  )
})
