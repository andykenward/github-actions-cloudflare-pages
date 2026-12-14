import assert from 'node:assert/strict'

import {debug} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {WranglerOptions} from '../wrangler.js'

import {entryFrom, runWrangler} from '../wrangler.js'

const PREFIX = `Wrangler:`

/**
 * The entry wrangler writes once it has created a Pages deployment. Only the
 * id is read; its other fields, and other entry types, are ignored.
 */
const PagesDeployDetailed = Schema.Struct({
  type: Schema.Literal('pages-deploy-detailed'),
  deployment_id: Schema.String
})

const decodeEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(PagesDeployDetailed)
)

/** The deployment id in wrangler's output file contents, if it wrote one. */
export const deploymentIdFrom = (output: string): string | undefined => {
  const deploymentId = entryFrom(output, decodeEntry)?.deployment_id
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
    options
  )

  const deploymentId = deploymentIdFrom(output)
  if (deploymentId === undefined) {
    debug(
      `${PREFIX} wrangler reported no deployment id; finding the deployment by commit hash`
    )
  }

  return {stdout, deploymentId}
})
