import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'

import {PayloadV1Inputs} from '@/common/inputs.js'
import {parseJson} from '@/common/json.js'

import type {PayloadGithubDeploymentV2} from './types.js'

import {PayloadV1, PayloadV2, PayloadWorkers} from './types.js'

// oxlint-disable-next-line unicorn/throw-new-error
class PayloadError extends Schema.TaggedError<
  PayloadError,
  {readonly brand: unique symbol}
>()('PayloadError', {
  message: Schema.String
}) {}

/**
 * A deployment payload arrives either already decoded or as a JSON string,
 * depending on how it was written. Each schema accepts both; a malformed
 * string decodes as neither and fails below rather than throwing.
 */
const decodeV2 = Schema.decodeUnknownOption(
  Schema.Union([PayloadV2, Schema.fromJsonString(PayloadV2)])
)
const decodeV1 = Schema.decodeUnknownOption(
  Schema.Union([PayloadV1, Schema.fromJsonString(PayloadV1)])
)
const decodeWorkers = Schema.decodeUnknownOption(
  Schema.Union([PayloadWorkers, Schema.fromJsonString(PayloadWorkers)])
)

/** The Cloudflare product a deployment is on. */
export type Product = 'pages' | 'workers'

/**
 * The product a payload records, without reading any input, or `undefined`
 * when the deploy actions didn't write it: another tool's deployment on the
 * same branch, such as GitHub Pages' or Vercel's.
 */
export const payloadProduct = (payload: unknown): Product | undefined => {
  if (Option.isSome(decodeWorkers(payload))) {
    return 'workers'
  }
  return Option.isSome(decodeV2(payload)) || Option.isSome(decodeV1(payload))
    ? 'pages'
    : undefined
}

/**
 * Whether a payload has the deploy actions' shape (a `cloudflare` or
 * `cloudflareId` key) but doesn't decode as one: written by them and then
 * edited, or by a version whose payload this one can't read. The delete
 * action skips it like another tool's, with a warning, since it can't tell
 * which Cloudflare deployment it records.
 */
export const isMalformedPayload = (payload: unknown): boolean => {
  const value = typeof payload === 'string' ? parseJson(payload) : payload
  return (
    payloadProduct(payload) === undefined &&
    Predicate.isObject(value) &&
    (Predicate.hasProperty(value, 'cloudflare') ||
      Predicate.hasProperty(value, 'cloudflareId'))
  )
}

/** The Workers deployment id a payload records, if it records one. */
export const workersDeploymentId = (payload: unknown): string | undefined =>
  Option.getOrUndefined(decodeWorkers(payload))?.cloudflare.id

/**
 * A decoded payload. `legacy` marks a Pages V1 payload, whose account and
 * project came from the action's inputs rather than the payload itself.
 */
export type DecodedPayload =
  | (PayloadGithubDeploymentV2 & {product: 'pages'; legacy: boolean})
  | (PayloadWorkers & {product: 'workers'})

/**
 * The Cloudflare deployment, URL and comment a GitHub Deployment's `payload`
 * records. A legacy V1 payload has no account or project, so those come from
 * the action's inputs — failing with `ConfigError` when they aren't set. Any
 * other payload fails with `PayloadError`.
 */
export const getPayload = Effect.fn('getPayload')(function* (
  payload: unknown
): Effect.fn.Return<
  DecodedPayload,
  PayloadError | Effect.Error<PayloadV1Inputs['Service']['cloudflare']>,
  PayloadV1Inputs
> {
  const payloadV2 = decodeV2(payload)
  if (Option.isSome(payloadV2)) {
    return {...payloadV2.value, product: 'pages', legacy: false}
  }

  const payloadWorkers = decodeWorkers(payload)
  if (Option.isSome(payloadWorkers)) {
    return {...payloadWorkers.value, product: 'workers'}
  }

  const payloadV1 = decodeV1(payload)
  if (Option.isSome(payloadV1)) {
    // V1 didn't embed the account and project; read them from the inputs.
    const {cloudflare} = yield* PayloadV1Inputs
    const {accountId, projectName} = yield* cloudflare

    return {
      url: payloadV1.value.url,
      commentId: payloadV1.value.commentId,
      cloudflare: {
        id: payloadV1.value.cloudflareId,
        accountId,
        projectName
      },
      product: 'pages',
      legacy: true
    }
  }

  return yield* new PayloadError({message: 'Payload is not valid'})
})
