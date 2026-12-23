import assert from 'node:assert/strict'

import {debug} from '@actions/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {WranglerOptions} from '../wrangler.js'

import {PREFIX, runWrangler} from '../wrangler.js'

/**
 * The entry wrangler writes once it has created a Pages deployment. Only the
 * id and URL are read; its other fields, and other entry types, are ignored.
 * An empty id is no entry, as nothing can be found or deleted by it.
 */
const PagesDeployDetailed = Schema.Struct({
  type: Schema.Literal('pages-deploy-detailed'),
  deployment_id: Schema.NonEmptyString,
  url: Schema.optional(Schema.String)
})

export type PagesDeployDetailed = typeof PagesDeployDetailed.Type

const decodeEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(PagesDeployDetailed)
)

/**
 * Runs `wrangler pages deploy`, returning its stdout and the id of the
 * deployment it created. The id comes from wrangler's output file; it is
 * `undefined` when there is none — a `wrangler-version` too old to write it.
 * `onEntry` gets wrangler's entry however it ended, a cancelled run included.
 */
export const wranglerPagesDeploy = Effect.fn('wranglerPagesDeploy')(function* ({
  projectName,
  directory,
  branch,
  commitHash,
  onEntry,
  ...options
}: WranglerOptions & {
  projectName: string
  directory: string
  branch: string
  commitHash: string
  onEntry: (entry: PagesDeployDetailed) => void
}) {
  assert.ok(commitHash.length > 0)

  const {stdout, entry} = yield* runWrangler(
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
    {decode: decodeEntry, onEntry}
  )

  const deploymentId = entry?.deployment_id
  if (deploymentId === undefined) {
    debug(
      `${PREFIX} wrangler reported no deployment id; finding the deployment by commit hash`
    )
  }

  return {stdout, deploymentId}
})
