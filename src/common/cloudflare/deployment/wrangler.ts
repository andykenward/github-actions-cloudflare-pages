import assert from 'node:assert/strict'

import {debug} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {RecordedDeployment} from '@/common/deployment.js'

import {TrackDeployment} from '@/common/deployment.js'

import type {WranglerOptions} from '../wrangler.js'

import {getCloudflareLogEndpoint} from '../api/endpoints.js'
import {PREFIX, runWrangler, wranglerEntry} from '../wrangler.js'

/**
 * The entry wrangler writes once it has created a Pages deployment. Only the
 * id and URL are read; its other fields, and other entry types, are ignored.
 */
const PagesDeployDetailed = Schema.Struct({
  type: Schema.Literal('pages-deploy-detailed'),
  deployment_id: Schema.String,
  url: Schema.optional(Schema.String)
})

const decodeEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(PagesDeployDetailed)
)

/**
 * What a cancelled run records of the deployment, before Cloudflare is asked
 * about it: `undefined` when wrangler reported none.
 */
const reportedDeployment = (
  output: string,
  {accountId, projectName}: {accountId: string; projectName: string}
): RecordedDeployment | undefined => {
  const entry = wranglerEntry(output, decodeEntry)
  if (entry === undefined) {
    return undefined
  }
  const cloudflare = {id: entry.deployment_id, accountId, projectName}
  const logUrl = getCloudflareLogEndpoint(cloudflare)
  const {url} = entry
  return {
    product: 'Cloudflare Pages',
    id: cloudflare.id,
    url: url !== undefined && URL.canParse(url) ? url : logUrl,
    logUrl,
    cloudflare
  }
}

/** The deployment id in wrangler's output file contents, if it wrote one. */
export const deploymentIdFrom = (output: string): string | undefined => {
  const deploymentId = wranglerEntry(output, decodeEntry)?.deployment_id
  assert.ok(deploymentId === undefined || deploymentId.length > 0)
  return deploymentId
}

/**
 * Runs `wrangler pages deploy`, returning its stdout and the id of the
 * deployment it created. The id comes from wrangler's output file; it is
 * `undefined` when there is none — a `wrangler-version` too old to write it.
 */
export const wranglerPagesDeploy = Effect.fn('wranglerPagesDeploy')(function* ({
  projectName,
  directory,
  branch,
  commitHash,
  ...options
}: WranglerOptions & {
  projectName: string
  directory: string
  branch: string
  commitHash: string
}) {
  assert.ok(commitHash.length > 0)
  const trackDeployment = yield* TrackDeployment

  const {stdout, output} = yield* runWrangler(
    [
      'pages',
      'deploy',
      directory,
      // `=` binds each value, so one starting with `-` can't read as a flag.
      `--project-name=${projectName}`,
      `--branch=${branch}`,
      '--commit-dirty=true',
      `--commit-hash=${commitHash}`
    ],
    options,
    contents =>
      Effect.sync(() => {
        const deployment = reportedDeployment(contents, {
          accountId: options.accountId,
          projectName
        })
        if (deployment) {
          trackDeployment(Effect.succeed(deployment))
        }
      })
  )

  const deploymentId = deploymentIdFrom(output)
  if (deploymentId === undefined) {
    debug(
      `${PREFIX} wrangler reported no deployment id; finding the deployment by commit hash`
    )
  }

  return {stdout, deploymentId}
})
