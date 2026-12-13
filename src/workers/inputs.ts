import type * as Effect from 'effect/Effect'

import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'

import {optionalInput, readInputs} from '@/common/config/provider.js'
import {deployConfigShared} from '@/common/deploy-inputs.js'
import {WorkersEnvironment} from '@/common/github/deployment/types.js'
import {
  INPUT_KEY_CLOUDFLARE_ENVIRONMENT,
  INPUT_KEY_CLOUDFLARE_WORKER_NAME
} from '@/input-keys'

/**
 * Production or preview. Required, with no default: Workers has no production
 * branch to infer it from, and a guess could deploy a branch to production.
 */
const CloudflareEnvironment = Schema.Trim.pipe(
  Schema.decodeTo(WorkersEnvironment)
)

const workersConfig = Config.all({
  ...deployConfigShared,
  cloudflareEnvironment: Config.schema(
    CloudflareEnvironment,
    INPUT_KEY_CLOUDFLARE_ENVIRONMENT
  ),
  /** The Worker; `undefined` leaves it to the Wrangler config's `name`. */
  cloudflareWorkerName: optionalInput(INPUT_KEY_CLOUDFLARE_WORKER_NAME)
})

/** Inputs only the Workers action uses. See `CommonInputs` on memoisation. */
export class WorkersInputs extends Context.Service<
  WorkersInputs,
  Effect.Success<typeof workersConfig>
>()('github-actions-cloudflare-pages/workers/inputs/WorkersInputs') {
  static readonly layer = Layer.effect(WorkersInputs, readInputs(workersConfig))
}
