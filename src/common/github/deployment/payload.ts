import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

import {PayloadV1Inputs} from '@/common/inputs.js'

import type {
  GitHubDeployment,
  PayloadGithubDeploymentV2,
  WorkersCloudflare
} from './types.js'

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

/**
 * The payload as the delete action reads it: `v2`, from `classifyPayload`,
 * when it decoded, else a V1 payload completed from the inputs.
 */
export const getPayload = Effect.fn('getPayload')(function* (
  payload: unknown,
  v2: PayloadGithubDeploymentV2 | undefined
): Effect.fn.Return<
  DecodedPayload,
  PayloadError | Effect.Error<PayloadV1Inputs['Service']['cloudflare']>,
  PayloadV1Inputs
> {
  if (v2 !== undefined) {
    return {...v2, legacy: false}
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

/** A listed deployment's payload, decoded once for everything that reads it. */
export type ClassifiedPayload = {
  /**
   * The product it is on. A payload naming a Worker is Workers, valid or not,
   * so it is filtered and counted with its product and fails on its own row.
   * Anything else counts as Pages, which is all there was before Workers
   * support.
   */
  product: CloudflareProduct
  /** The payload, when it is a valid V2 one; `getPayload` then skips decoding. */
  v2: PayloadGithubDeploymentV2 | undefined
  /**
   * The Workers deployment a valid payload records. One that isn't valid
   * fails its row before Cloudflare is asked, so it isn't one a run deletes.
   */
  workers: WorkersCloudflare | undefined
}

/** Decodes the payload once: its product and, when valid, its V2 form. */
export const classifyPayload = (payload: unknown): ClassifiedPayload => {
  const v2 = Option.getOrUndefined(decodeV2(payload))
  const workers =
    v2 !== undefined && isWorkersCloudflare(v2.cloudflare)
      ? v2.cloudflare
      : undefined
  // Only a payload that isn't valid V2 needs the looser Workers check.
  const product =
    workers !== undefined ||
    (v2 === undefined && Option.isSome(decodeWorkersMarker(payload)))
      ? 'workers'
      : 'pages'
  return {product, v2, workers}
}

/** A listed GitHub deployment with its payload classified. */
export type ListedDeployment = {
  deployment: GitHubDeployment
  classified: ClassifiedPayload
}

export const classifyDeployment = (
  deployment: GitHubDeployment
): ListedDeployment => ({
  deployment,
  classified: classifyPayload(deployment.payload)
})
