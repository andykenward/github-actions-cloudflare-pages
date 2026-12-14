import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {describe, expect, test, vi} from 'vitest'

import type {
  PayloadGithubDeploymentV1,
  PayloadGithubDeploymentV2
} from '@/common/github/deployment/types.js'

import {errorMessage} from '@/common/errors.js'
import {
  getPayload,
  isWorkersProduction,
  payloadProduct,
  workersDeploymentId
} from '@/common/github/deployment/payload.js'
import {PayloadV1Inputs} from '@/common/inputs.js'
import {
  INPUT_KEY_CLOUDFLARE_ACCOUNT_ID,
  INPUT_KEY_CLOUDFLARE_PROJECT_NAME
} from '@/input-keys'
import {stubInputEnv} from '@/tests/helpers/inputs.js'

const PAYLOAD_V1 = {
  cloudflareId: 'cf-id',
  commentId: 'comment-id-123',
  url: 'https://example.com'
} as const satisfies PayloadGithubDeploymentV1

const PAYLOAD_V2 = {
  cloudflare: {
    id: 'cf-id',
    accountId: 'cf-account-id',
    projectName: 'cf-project'
  },
  commentId: 'comment-id-123',
  url: 'https://example.com'
} as const satisfies PayloadGithubDeploymentV2

const PAYLOAD_WORKERS = {
  cloudflare: {
    id: 'cf-id',
    accountId: 'cf-account-id',
    workerName: 'cf-worker',
    environment: 'preview',
    previewId: 'cf-preview-id'
  },
  url: 'https://example.com'
} as const satisfies PayloadGithubDeploymentV2

/** A fresh `PayloadV1Inputs` per call, so env stubbed beforehand is read. */
const decode = (payload: unknown) =>
  getPayload(payload).pipe(Effect.provide(PayloadV1Inputs.layer))

// `Effect.fn` returns an anonymous function, so the title is a string.
// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('getPayload', () => {
  it.effect(
    'returns payload if it is already a PayloadGithubDeploymentV2',
    () =>
      Effect.gen(function* () {
        expect.assertions(1)

        const result = yield* decode(PAYLOAD_V2)

        expect(result).toMatchInlineSnapshot(`
        {
          "cloudflare": {
            "accountId": "cf-account-id",
            "id": "cf-id",
            "projectName": "cf-project",
          },
          "commentId": "comment-id-123",
          "legacy": false,
          "url": "https://example.com",
        }
      `)
      })
  )

  it.effect('returns transformed payload for old payloads', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      const result = yield* decode(PAYLOAD_V1)

      expect(result).toMatchInlineSnapshot(`
        {
          "cloudflare": {
            "accountId": "mock-cloudflare-account-id",
            "id": "cf-id",
            "projectName": "mock-cloudflare-project-name",
          },
          "commentId": "comment-id-123",
          "legacy": true,
          "url": "https://example.com",
        }
      `)
    })
  )

  it.effect('decodes a v2 payload supplied as a JSON string', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      // Previously the string was parsed only to sniff its shape, then the
      // original string was returned typed as an object, so callers
      // destructured `undefined`s out of it.
      const result = yield* decode(JSON.stringify(PAYLOAD_V2))

      expect(result).toStrictEqual({...PAYLOAD_V2, legacy: false})
    })
  )

  it.effect('decodes a v1 payload supplied as a JSON string', () =>
    Effect.gen(function* () {
      expect.assertions(1)

      const result = yield* decode(JSON.stringify(PAYLOAD_V1))

      expect(result).toStrictEqual({
        cloudflare: {
          accountId: 'mock-cloudflare-account-id',
          id: 'cf-id',
          projectName: 'mock-cloudflare-project-name'
        },
        commentId: 'comment-id-123',
        url: 'https://example.com',
        legacy: true
      })
    })
  )

  describe('errors', () => {
    const {url} = PAYLOAD_V2
    const {id, accountId, projectName} = PAYLOAD_V2.cloudflare

    // Each payload lacks exactly one field of the shape it resembles, so a
    // schema that stopped requiring that field would let its case decode.
    const BAD_PAYLOADS: Array<{missing: string; payload: unknown}> = [
      {missing: 'every field', payload: {invalidData: 'invalid'}},
      {missing: 'v1 url', payload: {cloudflareId: id}},
      {missing: 'v2 url', payload: {cloudflare: {id, accountId, projectName}}},
      {missing: 'v2 cloudflare', payload: {url, cloudflare: undefined}},
      {
        missing: 'a Workers preview previewId',
        payload: {
          url,
          cloudflare: {id, accountId, workerName: 'w', environment: 'preview'}
        }
      },
      {
        missing: 'v2 cloudflare.id',
        payload: {url, cloudflare: {accountId, projectName}}
      },
      {
        missing: 'v2 cloudflare.accountId',
        payload: {url, cloudflare: {id, projectName}}
      },
      {
        missing: 'v2 cloudflare.projectName',
        payload: {url, cloudflare: {id, accountId}}
      }
    ]

    it.effect.each(BAD_PAYLOADS)(
      'fails for a payload missing $missing',
      ({payload}) =>
        Effect.gen(function* () {
          expect.assertions(1)

          const error = yield* Effect.flip(decode(payload))

          expect(errorMessage(error)).toBe('Payload is not valid')
        })
    )

    it.effect('fails for a malformed JSON string instead of crashing', () =>
      Effect.gen(function* () {
        expect.assertions(1)

        const error = yield* Effect.flip(decode('{not valid json'))

        expect(errorMessage(error)).toBe('Payload is not valid')
      })
    )

    it.effect('fails for payloads v1 and missing inputs', () =>
      Effect.gen(function* () {
        expect.assertions(3)

        vi.unstubAllEnvs()

        expect(errorMessage(yield* Effect.flip(decode(PAYLOAD_V1)))).toBe(
          'Input required and not supplied: cloudflare-account-id'
        )

        stubInputEnv(INPUT_KEY_CLOUDFLARE_ACCOUNT_ID)

        expect(errorMessage(yield* Effect.flip(decode(PAYLOAD_V1)))).toBe(
          'Input required and not supplied: cloudflare-project-name'
        )

        stubInputEnv(INPUT_KEY_CLOUDFLARE_PROJECT_NAME)

        const {cloudflare} = yield* decode(PAYLOAD_V1)

        expect(cloudflare.accountId).toBe('mock-cloudflare-account-id')
      })
    )
  })

  it.effect('decodes a Workers payload, object or JSON string', () =>
    Effect.gen(function* () {
      expect.assertions(2)

      const expected = {...PAYLOAD_WORKERS, legacy: false}
      expect(yield* decode(PAYLOAD_WORKERS)).toStrictEqual(expected)
      expect(yield* decode(JSON.stringify(PAYLOAD_WORKERS))).toStrictEqual(
        expected
      )
    })
  )
})

describe(payloadProduct, () => {
  test.each([
    {payload: PAYLOAD_WORKERS, product: 'workers'},
    {payload: JSON.stringify(PAYLOAD_WORKERS), product: 'workers'},
    {payload: PAYLOAD_V2, product: 'pages'},
    {payload: PAYLOAD_V1, product: 'pages'},
    // Named for its Worker, so a bad Workers payload never reaches Pages.
    {
      payload: {cloudflare: {workerName: 'cf-worker', environment: 'staging'}},
      product: 'workers'
    },
    // Counted as it always was, before Workers support.
    {payload: 'not json', product: 'pages'}
  ])('reads $payload as $product', ({payload, product}) => {
    expect(payloadProduct(payload)).toBe(product)
  })
})

describe(isWorkersProduction, () => {
  test.each([
    {payload: PAYLOAD_WORKERS, production: false},
    {
      payload: {
        ...PAYLOAD_WORKERS,
        cloudflare: {
          id: 'cf-id',
          accountId: 'cf-account-id',
          workerName: 'cf-worker',
          environment: 'production'
        }
      },
      production: true
    },
    {payload: PAYLOAD_V2, production: false}
  ])('is $production for $payload', ({payload, production}) => {
    expect(isWorkersProduction(payload)).toBe(production)
  })
})

describe(workersDeploymentId, () => {
  test.each([
    {payload: PAYLOAD_WORKERS, id: 'cf-id'},
    {payload: JSON.stringify(PAYLOAD_WORKERS), id: 'cf-id'},
    {payload: PAYLOAD_V2, id: undefined},
    // Its row fails before Cloudflare is asked, so the run doesn't delete it.
    {
      payload: {cloudflare: {id: 'cf-id', workerName: 'cf-worker'}},
      id: undefined
    },
    {payload: 'not json', id: undefined}
  ])('reads $payload as $id', ({payload, id}) => {
    expect(workersDeploymentId(payload)).toBe(id)
  })
})
