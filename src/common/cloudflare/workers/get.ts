import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'

import {CloudflareApi, WITH_RESPONSE} from '../api/client.js'
import {PREVIEW_NOT_FOUND_CODE, WORKER_NOT_FOUND_CODE} from './delete.js'

/**
 * The newest deployment of the Preview named `previewName` that carries `tag`
 * (wrangler's `--tag`), with the Preview's id; `undefined` when there is none,
 * or no such Preview or Worker yet. Cloudflare lists the newest first
 * (checked live 2026-12-22).
 */
export const findWorkersPreviewDeployment = Effect.fn(
  'findWorkersPreviewDeployment'
)(
  function* ({
    accountId,
    workerName,
    previewName,
    tag
  }: {
    accountId: string
    workerName: string
    previewName: string
    tag: string
  }) {
    assert.ok(workerName.length > 0)
    assert.ok(previewName.length > 0)
    const cloudflare = yield* CloudflareApi

    // The endpoint takes a name for the id, which is what the payload records.
    const {id: previewId} = yield* cloudflare.result(client =>
      client.workersPreviewsGet(
        accountId,
        workerName,
        previewName,
        WITH_RESPONSE
      )
    )
    const deployments = yield* cloudflare.result(client =>
      client.workersPreviewsDeploymentsList(
        accountId,
        workerName,
        previewId,
        WITH_RESPONSE
      )
    )
    const deployment = deployments.find(
      ({annotations}) => annotations?.['workers/tag'] === tag
    )
    return deployment && {previewId, deployment}
  },
  Effect.catchReason('CloudflareApiError', 'ApiErrors', ({code}, failure) =>
    code === PREVIEW_NOT_FOUND_CODE || code === WORKER_NOT_FOUND_CODE
      ? Effect.undefined
      : Effect.fail(failure)
  )
)
