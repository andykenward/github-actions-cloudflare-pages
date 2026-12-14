import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'

import {CloudflareApi, WITH_RESPONSE} from '@/common/cloudflare/api/client.js'
import {deletePagesDeployment} from '@/common/cloudflare/pages/delete.js'
import {CommonInputs} from '@/common/inputs.js'

import 'dotenv/config'

/**
 * Each pass lists one page and deletes what it can, so a project with more
 * pages than this needs another run.
 */
const PASS_COUNT_MAX = 100

/** As many deletes at once as the delete action runs. */
const DELETE_CONCURRENCY = 5

const required = (name: string): string => {
  const value = process.env[name]
  assert.ok(value, `${name} environment variable not set`)
  return value
}

const accountId = required('CLOUDFLARE_ACCOUNT_ID')
const projectName = required('CLOUDFLARE_PROJECT_NAME')

/**
 * The action's Cloudflare client, given the token directly: `CommonInputs.layer`
 * reads action inputs and prints `::add-mask::<token>`, which a terminal shows
 * as plain text.
 */
const ScriptLayer = CloudflareApi.layer.pipe(
  Layer.provide(
    Layer.succeed(
      CommonInputs,
      CommonInputs.of({
        cloudflareApiToken: Redacted.make(required('CLOUDFLARE_API_TOKEN')),
        gitHubApiToken: Redacted.make('')
      })
    )
  )
)

/** One page of the project's preview deployments, newest first. */
const listPreviewDeployments = Effect.gen(function* () {
  const cloudflare = yield* CloudflareApi
  return yield* cloudflare.result(client =>
    client.pagesDeploymentGetDeployments(accountId, projectName, {
      params: {env: 'preview'},
      ...WITH_RESPONSE
    })
  )
})

/**
 * Deletes every preview deployment of the project, bypassing GitHub. Each
 * pass re-lists the first page, so it stops once a pass deletes nothing —
 * otherwise it would re-fetch the same undeletable deployments forever.
 */
const run = Effect.gen(function* () {
  for (let pass = 0; pass < PASS_COUNT_MAX; pass++) {
    const deployments = yield* listPreviewDeployments
    if (deployments.length === 0) {
      // oxlint-disable-next-line no-console
      console.log('---> No more deployments to delete')
      return
    }

    // oxlint-disable-next-line unicorn/no-array-for-each
    const deleted = yield* Effect.forEach(
      deployments,
      ({id}) =>
        deletePagesDeployment(
          {id, accountId, projectName},
          {projectGoneIsDeleted: true}
        ).pipe(
          Effect.as(true),
          Effect.catchTag('CloudflareApiError', error => {
            // oxlint-disable-next-line no-console
            console.error(`---> Deleting ${id} failed: ${error.message}`)
            return Effect.succeed(false)
          })
        ),
      {concurrency: DELETE_CONCURRENCY}
    )

    if (!deleted.includes(true)) {
      // oxlint-disable-next-line no-console
      console.log('---> No deployments could be deleted, stopping')
      return
    }
  }

  assert.fail(`Still deleting after ${PASS_COUNT_MAX} passes; run again`)
})

const exit = await Effect.runPromiseExit(run.pipe(Effect.provide(ScriptLayer)))
if (Exit.isFailure(exit)) {
  // oxlint-disable-next-line no-console
  console.error(exit.cause)
  process.exitCode = 1
}
