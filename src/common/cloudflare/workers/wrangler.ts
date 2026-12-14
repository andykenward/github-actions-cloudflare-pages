import type * as Option from 'effect/Option'

import assert from 'node:assert/strict'

import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {WranglerOptions} from '@/common/cloudflare/wrangler.js'

import {entryFrom, runWrangler} from '@/common/cloudflare/wrangler.js'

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

/** Any entry of `type`, read or not: tells "none" from "can't read it". */
const decodeType = (type: 'preview' | 'deploy') =>
  Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Struct({type: Schema.Literal(type)}))
  )
const DECODE_REPORTED = {
  preview: decodeType('preview'),
  deploy: decodeType('deploy')
} as const

/**
 * What both Workers commands are run with. `workerName` `undefined` leaves
 * the Worker to the Wrangler config file's `name`.
 */
export type WorkersWranglerOptions = WranglerOptions & {
  workerName: string | undefined
  tag: string
}

/**
 * Runs a Workers command and returns its stdout, the entry `decode` finds,
 * and whether wrangler wrote an entry of `type` at all (`reported`).
 */
const runWorkersWrangler = Effect.fn('runWorkersWrangler')(function* <A>(
  commandArguments: ReadonlyArray<string>,
  type: 'preview' | 'deploy',
  decode: (line: string) => Option.Option<A>,
  {tag, ...options}: WorkersWranglerOptions
) {
  assert.ok(tag.length > 0)
  assert.ok(commandArguments.length > 0)

  const {stdout, output} = yield* runWrangler(
    [...commandArguments, `--tag=${tag}`],
    options
  )

  const entry = entryFrom(output, decode)
  const reported = entryFrom(output, DECODE_REPORTED[type]) !== undefined
  assert.ok(entry === undefined || reported)
  return {stdout, entry, reported}
})

/**
 * Runs `wrangler preview`: creates or updates the Preview `previewName` and
 * deploys to it. Returns its stdout and the `preview` entry, `undefined` when
 * there is none.
 */
export const wranglerPreview = ({
  previewName,
  ...options
}: WorkersWranglerOptions & {previewName: string}) => {
  assert.ok(previewName.length > 0)
  const {workerName} = options
  return runWorkersWrangler(
    [
      'preview',
      // `=` binds each value, so one starting with `-` can't read as a flag.
      `--name=${previewName}`,
      ...(workerName === undefined ? [] : [`--worker-name=${workerName}`])
    ],
    'preview',
    decodePreview,
    options
  )
}

/**
 * Runs `wrangler deploy`: uploads a version and deploys it to production.
 * Returns its stdout and the `deploy` entry, `undefined` when there is none.
 */
export const wranglerDeploy = (options: WorkersWranglerOptions) => {
  const {workerName} = options
  assert.ok(workerName === undefined || workerName.length > 0)
  return runWorkersWrangler(
    ['deploy', ...(workerName === undefined ? [] : [`--name=${workerName}`])],
    'deploy',
    decodeDeploy,
    options
  )
}
