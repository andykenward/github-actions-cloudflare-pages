import type * as Effect from 'effect/Effect'

import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'

import {optionalInput, readInputs} from '@/common/config/provider.js'
import {CloudflareProduct} from '@/common/github/deployment/payload.js'
import {
  INPUT_KEY_CLOUDFLARE_PRODUCT,
  INPUT_KEY_GITHUB_ENVIRONMENT,
  INPUT_KEY_KEEP_LATEST
} from '@/input-keys'

/** One listing reads at most this many deployments (`PageCountMax` × `PAGE_SIZE`). */
const KEEP_LATEST_MAX = 10_000

/** A count of deployments to keep: `0` up to what one listing can hold. */
const KeepLatest = Schema.Natural.check(
  Schema.isLessThanOrEqualTo(KEEP_LATEST_MAX)
)

/**
 * One Cloudflare product, to limit the deletion to. Blank means both, so a
 * whitespace-only input gets the default like an absent one.
 */
const CloudflareProductInput = Schema.Trim.pipe(
  Schema.decodeTo(Schema.Literals(['', ...CloudflareProduct.literals]))
)

const deleteConfig = Config.all({
  /**
   * How many of the newest deployments to keep. Absent and empty both mean
   * `0`; a negative number is rejected rather than sliced from the end.
   */
  keepLatest: Config.schema(KeepLatest, INPUT_KEY_KEEP_LATEST).pipe(
    Config.withDefault(0)
  ),
  /** GitHub Environment to limit the deletion to; `undefined` means all. */
  gitHubEnvironment: optionalInput(INPUT_KEY_GITHUB_ENVIRONMENT),
  /**
   * The Cloudflare product to limit the deletion to; `undefined` means both,
   * each keeping its own `keepLatest`.
   */
  cloudflareProduct: Config.schema(
    CloudflareProductInput,
    INPUT_KEY_CLOUDFLARE_PRODUCT
  ).pipe(
    Config.withDefault(''),
    Config.map(product => (product === '' ? undefined : product))
  )
})

/** Inputs only the delete action uses. See `CommonInputs` on memoisation. */
export class DeleteInputs extends Context.Service<
  DeleteInputs,
  Effect.Success<typeof deleteConfig>
>()('github-actions-cloudflare-pages/delete/inputs/DeleteInputs') {
  static readonly layer = Layer.effect(DeleteInputs, readInputs(deleteConfig))
}
