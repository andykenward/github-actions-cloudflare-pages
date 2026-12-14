import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {WranglerOptions} from '@/common/cloudflare/deployment/wrangler.js'

import {
  entryFrom,
  runWrangler
} from '@/common/cloudflare/deployment/wrangler.js'

/**
 * The entry `wrangler preview` writes once the Preview deployment is live.
 * Only the fields read are listed. The URL lists are empty, or absent, when
 * the Worker has preview URLs turned off.
 */
const PreviewEntry = Schema.Struct({
  type: Schema.Literal('preview'),
  worker_name: Schema.String,
  preview_id: Schema.String,
  preview_urls: Schema.optional(Schema.Array(Schema.String)),
  deployment_id: Schema.String,
  deployment_urls: Schema.optional(Schema.Array(Schema.String))
})

/**
 * The entry `wrangler deploy` writes once the version is deployed. `targets`
 * are display strings, not all of them URLs: `example.com (custom domain)`,
 * `example.com/*`, `schedule: 0 0 * * *`. Wrangler types `worker_name` as
 * nullable.
 */
const DeployEntry = Schema.Struct({
  type: Schema.Literal('deploy'),
  worker_name: Schema.NullOr(Schema.String),
  version_id: Schema.String,
  targets: Schema.optional(Schema.Array(Schema.String))
})

export type PreviewEntry = typeof PreviewEntry.Type
export type DeployEntry = typeof DeployEntry.Type

const decodePreview = Schema.decodeUnknownOption(
  Schema.fromJsonString(PreviewEntry)
)
const decodeDeploy = Schema.decodeUnknownOption(
  Schema.fromJsonString(DeployEntry)
)

/** `undefined` leaves the Worker to the Wrangler config file's `name`. */
type WorkerName = string | undefined

/**
 * Runs `wrangler preview`: creates or updates the Preview `previewName` and
 * deploys to it. Returns its stdout and the `preview` entry, `undefined` when
 * there is none.
 */
export const wranglerPreview = Effect.fn('wranglerPreview')(function* ({
  previewName,
  workerName,
  tag,
  ...options
}: WranglerOptions & {
  previewName: string
  workerName: WorkerName
  tag: string
}) {
  assert.ok(previewName.length > 0)
  assert.ok(tag.length > 0)

  const {stdout, output} = yield* runWrangler(
    [
      'preview',
      // `=` binds each value, so one starting with `-` can't read as a flag.
      `--name=${previewName}`,
      `--tag=${tag}`,
      ...(workerName === undefined ? [] : [`--worker-name=${workerName}`])
    ],
    options
  )

  return {stdout, entry: entryFrom(output, decodePreview)}
})

/**
 * Runs `wrangler deploy`: uploads a version and deploys it to production.
 * Returns its stdout and the `deploy` entry, `undefined` when there is none.
 */
export const wranglerDeploy = Effect.fn('wranglerDeploy')(function* ({
  workerName,
  tag,
  ...options
}: WranglerOptions & {
  workerName: WorkerName
  tag: string
}) {
  assert.ok(tag.length > 0)

  const {stdout, output} = yield* runWrangler(
    [
      'deploy',
      `--tag=${tag}`,
      ...(workerName === undefined ? [] : [`--name=${workerName}`])
    ],
    options
  )

  return {stdout, entry: entryFrom(output, decodeDeploy)}
})
