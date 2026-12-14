import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

import {createWorkersDeployment} from '@/common/cloudflare/workers/create.js'
import {runDeploy} from '@/common/deploy.js'
import {CommonLayer} from '@/common/layer.js'

import {WorkersInputs} from './inputs.js'

/** Every service `run` needs, built from the action inputs and runner env. */
export const WorkersLayer = Layer.mergeAll(CommonLayer, WorkersInputs.layer)

/** See the note on `run` in `src/deploy/main.ts`. */
export const run = Effect.gen(function* () {
  const {
    cloudflareAccountId,
    cloudflareEnvironment,
    cloudflareWorkerName,
    workingDirectory,
    branch,
    gitHubEnvironment,
    pullRequestNumber,
    wranglerVersion,
    wranglerCommentOutput
  } = yield* WorkersInputs

  yield* runDeploy({
    deploy: createWorkersDeployment({
      environment: cloudflareEnvironment,
      branch,
      accountId: cloudflareAccountId,
      workerName: cloudflareWorkerName,
      workingDirectory,
      wranglerVersion
    }),
    gitHubEnvironment,
    pullRequestNumber,
    wranglerCommentOutput
  })
})
