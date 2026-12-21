import * as Schema from 'effect/Schema'

const CommentId = Schema.optional(Schema.String)

/**
 * A Cloudflare id or name: it goes into a Cloudflare API path, where an empty
 * one would name a different resource (`…/deployments/` is the list).
 */
const CloudflareName = Schema.NonEmptyString

/**
 * A struct that holds exactly `fields`. `Schema.Struct` drops any other key,
 * so a `cloudflare` holding both products' keys would read, and be written,
 * as whichever union member comes first. Here a decode fails on another key
 * in the input, and an encode on one in the value. A key whose value is
 * `undefined` is no key: JSON drops it, so it is never written.
 */
const ExactStruct = <Fields extends Schema.Struct.Fields>(fields: Fields) => {
  const onlyFields = Schema.makeFilter((value: object) =>
    Object.entries(value).every(
      ([key, entry]) => entry === undefined || Object.hasOwn(fields, key)
    )
  )
  return Schema.Record(Schema.String, Schema.Unknown)
    .check(onlyFields)
    .pipe(Schema.decodeTo(Schema.Struct(fields).check(onlyFields)))
}

/** Payloads written before the Cloudflare account/project were embedded. */
export const PayloadV1 = Schema.Struct({
  url: Schema.String,
  commentId: CommentId,
  cloudflareId: CloudflareName
})

/** The Pages deployment a V2 payload records. */
const PagesCloudflare = ExactStruct({
  id: CloudflareName,
  accountId: CloudflareName,
  projectName: CloudflareName
})

/** The current Pages payload shape, written by `createGitHubDeployment`. */
export const PayloadV2 = Schema.Struct({
  url: Schema.String,
  commentId: CommentId,
  cloudflare: PagesCloudflare
})

/**
 * The Workers deployment a Workers payload records: a production version, or
 * a deployment in the Preview `previewId`. It has no `projectName`, so a
 * delete action released before Workers support rejects it as invalid
 * instead of sending its id to the Pages API.
 */
const WorkersCloudflare = Schema.Union([
  ExactStruct({
    id: CloudflareName,
    accountId: CloudflareName,
    workerName: CloudflareName,
    environment: Schema.Literal('production')
  }),
  ExactStruct({
    id: CloudflareName,
    accountId: CloudflareName,
    workerName: CloudflareName,
    environment: Schema.Literal('preview'),
    previewId: CloudflareName
  })
])

/** The payload the Workers deploy action writes. */
export const PayloadWorkers = Schema.Struct({
  url: Schema.String,
  commentId: CommentId,
  cloudflare: WorkersCloudflare
})

/**
 * Every payload the deploy actions write today: `PayloadV2` or
 * `PayloadWorkers`, as one struct so a `Deployment` of either encodes.
 */
export const Payload = Schema.Struct({
  url: Schema.String,
  commentId: CommentId,
  cloudflare: Schema.Union([PagesCloudflare, WorkersCloudflare])
})

export type PayloadGithubDeploymentV1 = typeof PayloadV1.Type
export type PayloadGithubDeploymentV2 = typeof PayloadV2.Type
export type PayloadWorkers = typeof PayloadWorkers.Type
export type WorkersCloudflare = typeof WorkersCloudflare.Type
export type PayloadCloudflare = (typeof Payload.Type)['cloudflare']

/**
 * A deployment as the REST list endpoint returns it — only the fields the
 * delete action reads; decoding drops the rest. `payload` arrives as the
 * object GitHub stored, or as a JSON string: `getPayload` decodes either.
 */
export const GitHubDeployment = Schema.Struct({
  node_id: Schema.String,
  environment: Schema.String,
  payload: Schema.Unknown
})

export type GitHubDeployment = typeof GitHubDeployment.Type
