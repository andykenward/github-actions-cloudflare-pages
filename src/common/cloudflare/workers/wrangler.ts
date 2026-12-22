import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {WranglerOptions} from '@/common/cloudflare/wrangler.js'

import {runWrangler, wranglerEntry} from '@/common/cloudflare/wrangler.js'

/**
 * The entry `wrangler preview` writes once the Preview deployment is live.
 * Only the fields read are listed. Ids go into the GitHub Deployment's
 * payload and from there into Cloudflare API paths, so an empty one is no
 * entry. wrangler 4.135.0 leaves out
 * `worker_name`, and the URL lists are empty or absent when the Worker has
 * preview URLs turned off.
 */
const PreviewEntry = Schema.Struct({
  type: Schema.Literal('preview'),
  worker_name: Schema.optional(Schema.String),
  preview_id: Schema.NonEmptyString,
  preview_urls: Schema.optional(Schema.Array(Schema.String)),
  deployment_id: Schema.NonEmptyString,
  deployment_urls: Schema.optional(Schema.Array(Schema.String))
})

/**
 * The entry `wrangler deploy` writes once the version is deployed. `targets`
 * are display strings, not all of them URLs: `example.com (custom domain)`,
 * `example.com/*`. Wrangler types `worker_name` as nullable.
 */
const DeployEntry = Schema.Struct({
  type: Schema.Literal('deploy'),
  worker_name: Schema.optional(Schema.NullOr(Schema.String)),
  version_id: Schema.NonEmptyString,
  targets: Schema.optional(Schema.Array(Schema.String))
})

export type PreviewEntry = typeof PreviewEntry.Type
export type DeployEntry = typeof DeployEntry.Type

/** Either entry: each command writes only its own. */
const decodeEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([PreviewEntry, DeployEntry]))
)

/**
 * Runs `wrangler preview` when `previewName` is set — creating or updating
 * that Preview and deploying to it — or else `wrangler deploy`, which
 * deploys to production. `workerName` `undefined` leaves the Worker to the
 * Wrangler config file's `name`; `tag` labels the version. Returns stdout
 * and the command's entry, `undefined` when wrangler wrote none. `onEntry`
 * gets the entry however wrangler ended, a cancelled run included.
 */
export const wranglerWorkers = Effect.fn('wranglerWorkers')(function* ({
  previewName,
  workerName,
  tag,
  onEntry,
  ...options
}: WranglerOptions & {
  previewName: string | undefined
  workerName: string | undefined
  tag: string
  onEntry: (entry: PreviewEntry | DeployEntry) => void
}) {
  assert.ok(tag.length > 0)
  assert.ok(previewName === undefined || previewName.length > 0)
  assert.ok(workerName === undefined || workerName.length > 0)
  // `=` binds each value, so one starting with `-` can't read as a flag.
  const [command, workerFlag] =
    previewName === undefined
      ? [['deploy'], '--name']
      : [['preview', `--name=${previewName}`], '--worker-name']
  const {stdout, output} = yield* runWrangler(
    [
      ...command,
      `--tag=${tag}`,
      ...(workerName === undefined ? [] : [`${workerFlag}=${workerName}`])
    ],
    options,
    contents =>
      Effect.sync(() => {
        const entry = wranglerEntry(contents, decodeEntry)
        if (entry) {
          onEntry(entry)
        }
      })
  )
  return {stdout, entry: wranglerEntry(output, decodeEntry)}
})
