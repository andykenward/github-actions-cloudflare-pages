import type * as Effect from 'effect/Effect'

import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

import {optionalInput, readInputs} from '@/common/config/provider.js'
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

/** The one product to delete deployments of. */
const CloudflareProduct = Schema.Trim.pipe(
  Schema.decodeTo(Schema.Literals(['pages', 'workers']))
)

const deleteConfig = Config.all({
  /**
   * How many of the newest deployments to keep. Required here: the runner
   * sets an omitted input to action.yml's `'0'`, so only a blank value (an
   * unset variable in `keep-latest: ${{ vars.KEEP }}`) is missing, and it
   * fails rather than meaning `0`, which deletes every deployment. A
   * negative number is rejected rather than sliced from the end.
   */
  keepLatest: Config.schema(KeepLatest, INPUT_KEY_KEEP_LATEST),
  /** GitHub Environment to limit the deletion to; `undefined` means all. */
  gitHubEnvironment: optionalInput(INPUT_KEY_GITHUB_ENVIRONMENT),
  /** Product to limit the deletion to; `undefined` means both. */
  cloudflareProduct: Config.schema(
    CloudflareProduct,
    INPUT_KEY_CLOUDFLARE_PRODUCT
  ).pipe(
    Config.option,
    Config.map(product => Option.getOrUndefined(product))
  )
})

/** Inputs only the delete action uses. See `CommonInputs` on memoisation. */
export class DeleteInputs extends Context.Service<
  DeleteInputs,
  Effect.Success<typeof deleteConfig>
>()('github-actions-cloudflare-pages/delete/inputs/DeleteInputs') {
  static readonly layer = Layer.effect(DeleteInputs, readInputs(deleteConfig))
}
