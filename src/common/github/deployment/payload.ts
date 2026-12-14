import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

import {PayloadV1Inputs} from '@/common/inputs.js'

import type {PayloadGithubDeploymentV2} from './types.js'

import {isWorkersCloudflare, PayloadV1, PayloadV2} from './types.js'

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

/**
 * A decoded payload. `legacy` marks a V1 one, whose account and project come
 * from inputs rather than from the payload.
 */
type DecodedPayload = PayloadGithubDeploymentV2 & {legacy: boolean}

export const getPayload = Effect.fn('getPayload')(function* (
  payload: unknown
): Effect.fn.Return<
  DecodedPayload,
  PayloadError | Effect.Error<PayloadV1Inputs['Service']['cloudflare']>,
  PayloadV1Inputs
> {
  const payloadV2 = decodeV2(payload)
  if (Option.isSome(payloadV2)) {
    return {...payloadV2.value, legacy: false}
  }

  const payloadV1 = decodeV1(payload)
  if (Option.isSome(payloadV1)) {
    /**
     * To support old payloads we need to get the Cloudflare Account Id and Cloudflare Project Name.
     */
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
      legacy: true
    }
  }

  return yield* new PayloadError({message: 'Payload is not valid'})
})

/** The Cloudflare products a deployment payload can belong to. */
export const CloudflareProduct = Schema.Literals(['pages', 'workers'])

export type CloudflareProduct = typeof CloudflareProduct.Type

/**
 * Just enough of a Workers payload to tell it apart, even when the rest of it
 * is invalid: a `workerName`, which no Pages payload has.
 */
const WorkersMarker = Schema.Struct({
  cloudflare: Schema.Struct({
    workerName: Schema.String,
    id: Schema.optional(Schema.String)
  })
})
const decodeWorkersMarker = Schema.decodeUnknownOption(
  Schema.Union([WorkersMarker, Schema.fromJsonString(WorkersMarker)])
)

/**
 * Which product the payload's deployment is on, without reading any input.
 * A payload naming a Worker is Workers, valid or not, so it is filtered and
 * counted with its product and fails on its own row. Anything else counts as
 * Pages, which is all there was before Workers support.
 */
export const payloadProduct = (payload: unknown): CloudflareProduct =>
  Option.isSome(decodeWorkersMarker(payload)) ? 'workers' : 'pages'

/**
 * The Workers deployment a payload records, when the payload is valid. One that
 * isn't fails its row before Cloudflare is asked, so it isn't one a run
 * deletes.
 */
const workersCloudflare = (payload: unknown) => {
  const decoded = Option.getOrUndefined(decodeV2(payload))?.cloudflare
  return decoded !== undefined && isWorkersCloudflare(decoded)
    ? decoded
    : undefined
}

/** The Cloudflare id of a valid Workers payload's deployment. */
export const workersDeploymentId = (payload: unknown): string | undefined =>
  workersCloudflare(payload)?.id

/** Whether a valid payload records a Workers production deploy. */
export const isWorkersProduction = (payload: unknown): boolean =>
  workersCloudflare(payload)?.environment === 'production'
