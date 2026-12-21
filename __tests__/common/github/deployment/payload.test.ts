import {it} from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {describe, expect, test, vi} from 'vitest'

import type {
  PayloadGithubDeploymentV1,
  PayloadGithubDeploymentV2,
  PayloadWorkers
} from '@/common/github/deployment/types.js'

import {errorMessage} from '@/common/errors.js'
import {
  getPayload,
  isMalformedPayload,
  payloadProduct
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

const PAYLOAD_WORKERS_PREVIEW = {
  cloudflare: {
    id: 'workers-deployment-id',
    accountId: 'cf-account-id',
    workerName: 'cf-worker',
    environment: 'preview',
    previewId: 'workers-preview-id'
  },
  commentId: 'comment-id-123',
  url: 'https://abc123-cf-worker.example.workers.dev'
} as const satisfies PayloadWorkers

const PAYLOAD_WORKERS_PRODUCTION = {
  cloudflare: {
    id: 'workers-version-id',
    accountId: 'cf-account-id',
    workerName: 'cf-worker',
    environment: 'production'
  },
  url: 'https://cf-worker.example.workers.dev'
} as const satisfies PayloadWorkers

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
          "product": "pages",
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
          "product": "pages",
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

      expect(result).toStrictEqual({
        ...PAYLOAD_V2,
        product: 'pages',
        legacy: false
      })
    })
  )

  it.effect.each([
    {
      name: 'preview',
      payload: PAYLOAD_WORKERS_PREVIEW,
      input: PAYLOAD_WORKERS_PREVIEW
    },
    {
      name: 'production',
      payload: PAYLOAD_WORKERS_PRODUCTION,
      input: PAYLOAD_WORKERS_PRODUCTION
    },
    {
      name: 'preview as JSON',
      payload: PAYLOAD_WORKERS_PREVIEW,
      input: JSON.stringify(PAYLOAD_WORKERS_PREVIEW)
    }
  ])('decodes a Workers $name payload', ({payload, input}) =>
    Effect.gen(function* () {
      expect.assertions(1)

      expect(yield* decode(input)).toStrictEqual({
        ...payload,
        product: 'workers'
      })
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
        product: 'pages',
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
      },
      {
        missing: 'Workers cloudflare.workerName',
        payload: {
          url,
          cloudflare: {id, accountId, environment: 'production'}
        }
      },
      {
        missing: 'Workers preview cloudflare.previewId',
        payload: {
          url,
          cloudflare: {
            id,
            accountId,
            workerName: 'cf-worker',
            environment: 'preview'
          }
        }
      },
      {
        missing: 'a valid Workers cloudflare.environment',
        payload: {
          url,
          cloudflare: {
            id,
            accountId,
            workerName: 'cf-worker',
            environment: 'staging'
          }
        }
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
})

// oxlint-disable-next-line vitest/prefer-describe-function-title
describe('payloadProduct', () => {
  test.each([
    {
      name: 'a Workers payload',
      payload: PAYLOAD_WORKERS_PREVIEW,
      expected: 'workers'
    },
    {
      name: 'a Workers payload as JSON',
      payload: JSON.stringify(PAYLOAD_WORKERS_PRODUCTION),
      expected: 'workers'
    },
    {name: 'a Pages V2 payload', payload: PAYLOAD_V2, expected: 'pages'},
    {name: 'a Pages V1 payload', payload: PAYLOAD_V1, expected: 'pages'},
    {
      name: 'a payload another tool wrote',
      payload: {invalidData: 'invalid'},
      expected: undefined
    },
    {name: 'a malformed JSON payload', payload: '{', expected: undefined},
    {
      name: 'a payload of both a Pages and a Workers shape',
      payload: {
        ...PAYLOAD_V2,
        cloudflare: {
          ...PAYLOAD_V2.cloudflare,
          ...PAYLOAD_WORKERS_PRODUCTION.cloudflare
        }
      },
      expected: undefined
    },
    {
      name: 'a V1 payload with a Workers shape',
      payload: {
        ...PAYLOAD_WORKERS_PREVIEW,
        cloudflareId: PAYLOAD_V1.cloudflareId
      },
      expected: undefined
    }
  ])('counts $name as $expected', ({payload, expected}) => {
    expect.assertions(1)

    expect(payloadProduct(payload)).toBe(expected)
  })
})

describe(isMalformedPayload, () => {
  test.each([
    {name: 'a Pages V2 payload', payload: PAYLOAD_V2, expected: false},
    {
      name: 'a Workers payload as JSON',
      payload: JSON.stringify(PAYLOAD_WORKERS_PREVIEW),
      expected: false
    },
    {name: "GitHub Pages' empty payload", payload: {}, expected: false},
    {
      name: "another tool's payload",
      payload: {url: 'https://example.vercel.app'},
      expected: false
    },
    {name: 'a plain-text payload', payload: 'deployed', expected: false},
    {
      name: 'a V2 payload missing its project',
      payload: {
        url: PAYLOAD_V2.url,
        cloudflare: {id: 'id', accountId: 'account'}
      },
      expected: true
    },
    {
      name: 'a V1 payload whose id is a number, as JSON',
      payload: JSON.stringify({url: PAYLOAD_V1.url, cloudflareId: 42}),
      expected: true
    },
    {
      name: 'a V1 payload with an empty id',
      payload: {...PAYLOAD_V1, cloudflareId: ''},
      expected: true
    },
    {
      name: 'a V2 payload whose cloudflare has another key',
      payload: {
        ...PAYLOAD_V2,
        cloudflare: {...PAYLOAD_V2.cloudflare, branch: 'main'}
      },
      expected: true
    },
    {
      name: 'a V2 payload with an empty id',
      payload: {
        ...PAYLOAD_V2,
        cloudflare: {...PAYLOAD_V2.cloudflare, id: ''}
      },
      expected: true
    },
    {
      name: 'a V2 payload with an empty project',
      payload: {
        ...PAYLOAD_V2,
        cloudflare: {...PAYLOAD_V2.cloudflare, projectName: ''}
      },
      expected: true
    },
    {
      name: 'a Workers payload with an empty Worker name',
      payload: {
        ...PAYLOAD_WORKERS_PREVIEW,
        cloudflare: {...PAYLOAD_WORKERS_PREVIEW.cloudflare, workerName: ''}
      },
      expected: true
    },
    {
      name: 'a Workers payload with an empty Preview id',
      payload: {
        ...PAYLOAD_WORKERS_PREVIEW,
        cloudflare: {...PAYLOAD_WORKERS_PREVIEW.cloudflare, previewId: ''}
      },
      expected: true
    }
  ])('says $name is malformed: $expected', ({payload, expected}) => {
    expect.assertions(1)

    expect(isMalformedPayload(payload)).toBe(expected)
  })
})
