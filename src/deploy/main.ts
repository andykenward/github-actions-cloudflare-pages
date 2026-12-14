import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

import {createCloudflareDeployment} from '@/common/cloudflare/deployment/create.js'
import {runDeploy} from '@/common/deploy.js'
import {CommonLayer} from '@/common/layer.js'

import {DeployInputs} from './inputs.js'

/** Every service `run` needs, built from the action inputs and runner env. */
export const DeployLayer = Layer.mergeAll(CommonLayer, DeployInputs.layer)

/**
 * Exported as an Effect value rather than a function: Effect is already lazy,
 * so a zero-argument wrapper is pure indirection (`effecttsgo/lazy-effect`).
 * Requires the services in `DeployLayer`; tests can provide their own.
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
