import type * as Effect from 'effect/Effect'

import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Layer from 'effect/Layer'

import {input, readInputs} from '@/common/config/provider.js'
import {deployConfigShared} from '@/common/deploy-inputs.js'
import {cloudflareProjectNameConfig} from '@/common/inputs.js'
import {INPUT_KEY_DIRECTORY} from '@/input-keys'

const deployConfig = Config.all({
  ...deployConfigShared,
  /** Cloudflare Pages Project Name */
  cloudflareProjectName: cloudflareProjectNameConfig,
  /** Directory of static files to upload */
  directory: input(INPUT_KEY_DIRECTORY)
})

/** Inputs only the deploy action uses. See `CommonInputs` on memoisation. */
export class DeployInputs extends Context.Service<
  DeployInputs,
  Effect.Success<typeof deployConfig>
>()('github-actions-cloudflare-pages/deploy/inputs/DeployInputs') {
  static readonly layer = Layer.effect(DeployInputs, readInputs(deployConfig))
}
