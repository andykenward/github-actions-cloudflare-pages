import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

import {createCloudflareDeployment} from '@/common/cloudflare/deployment/create.js'
import {runDeploy} from '@/common/deploy.js'
import {CommonLayer} from '@/common/layer.js'

import {DeployInputs} from './inputs.js'

export const DeployLayer = Layer.mergeAll(CommonLayer, DeployInputs.layer)

/**
 * An Effect value rather than a function: Effect is already lazy, so a
 * zero-argument wrapper is pure indirection (`effecttsgo/lazy-effect`).
 */
export const run = Effect.gen(function* () {
  const {
    cloudflareAccountId,
    cloudflareProjectName,
    directory,
    workingDirectory,
    branch,
    gitHubEnvironment,
    pullRequestNumber,
    wranglerVersion,
    wranglerCommentOutput
  } = yield* DeployInputs

  yield* runDeploy({
    deploy: createCloudflareDeployment({
      accountId: cloudflareAccountId,
      projectName: cloudflareProjectName,
      directory,
      workingDirectory,
      branch,
      wranglerVersion
    }),
    gitHubEnvironment,
    pullRequestNumber,
    wranglerCommentOutput
  })
})
