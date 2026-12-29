import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'

import {PayloadV1Inputs} from '@/common/inputs.js'
import {parseJson} from '@/common/json.js'

import type {
  PayloadGithubDeploymentV1,
  PayloadGithubDeploymentV2
} from './types.js'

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

export type Product = 'pages' | 'workers'

/** The one shape a payload decodes as; `legacy` marks a Pages V1 payload. */
type PayloadShape =
  | {product: 'workers'; payload: PayloadWorkers}
  | {product: 'pages'; legacy?: never; payload: PayloadGithubDeploymentV2}
  | {product: 'pages'; legacy: true; payload: PayloadGithubDeploymentV1}

/**
 * The one shape a payload decodes as, or `undefined` when it decodes as none.
 * A `cloudflare` holds exactly its product's keys, so V2 and Workers never
 * both fit. A payload with both a `cloudflare` and a V1 `cloudflareId` key
 * records no product either: V1 was written before `cloudflare` existed, so
 * it can't tell which Cloudflare deployment it records, and deleting it as
 * one while counting it as another would remove a deployment the run never
 * selected.
 */
const payloadShape = (payload: unknown): PayloadShape | undefined => {
  const value = typeof payload === 'string' ? parseJson(payload) : payload
  if (
    Predicate.hasProperty(value, 'cloudflare') &&
    Predicate.hasProperty(value, 'cloudflareId')
  ) {
    return undefined
  }
  const workers = decodeWorkers(payload)
  if (Option.isSome(workers)) {
    return {product: 'workers', payload: workers.value}
  }
  const v2 = decodeV2(payload)
  if (Option.isSome(v2)) {
    return {product: 'pages', payload: v2.value}
  }
  const v1 = decodeV1(payload)
  if (Option.isSome(v1)) {
    return {product: 'pages', legacy: true, payload: v1.value}
  }
  return undefined
}

/**
 * The product a payload records, without reading any input, or `undefined`
 * when the deploy actions didn't write it: another tool's deployment on the
 * same branch, such as GitHub Pages' or Vercel's.
 */
export const payloadProduct = (payload: unknown): Product | undefined =>
  payloadShape(payload)?.product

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
    (Predicate.hasProperty(value, 'cloudflare') ||
      Predicate.hasProperty(value, 'cloudflareId'))
  )
}

/**
 * The URL and comment a payload records, or `undefined` when it doesn't
 * decode. Reads no input, so it has them for a V1 payload `getPayload` fails
 * on.
 */
export const payloadDetails = (
  payload: unknown
): {url: string; commentId?: string | undefined} | undefined =>
  payloadShape(payload)?.payload

export const workersDeploymentId = (payload: unknown): string | undefined => {
  const shape = payloadShape(payload)
  return shape?.product === 'workers' ? shape.payload.cloudflare.id : undefined
}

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
  const shape = payloadShape(payload)
  if (shape === undefined) {
    return yield* new PayloadError({message: 'Payload is not valid'})
  }
  if (shape.product === 'workers') {
    return {...shape.payload, product: 'workers'}
  }
  if (shape.legacy !== true) {
    return {...shape.payload, product: 'pages', legacy: false}
  }

  // V1 didn't embed the account and project; read them from the inputs.
  const {cloudflare} = yield* PayloadV1Inputs
  const {accountId, projectName} = yield* cloudflare

  return {
    url: shape.payload.url,
    commentId: shape.payload.commentId,
    cloudflare: {id: shape.payload.cloudflareId, accountId, projectName},
    product: 'pages',
    legacy: true
  }
})
