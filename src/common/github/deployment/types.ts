import * as Schema from 'effect/Schema'

const CommentId = Schema.optional(Schema.String)

/** Payloads written before the Cloudflare account/project were embedded. */
export const PayloadV1 = Schema.Struct({
  url: Schema.String,
  commentId: CommentId,
  cloudflareId: Schema.String
})

/** Where a Cloudflare Pages deployment lives. */
const PagesCloudflare = Schema.Struct({
  id: Schema.String,
  accountId: Schema.String,
  projectName: Schema.String
})

/** Where a Workers deployment went: the action's `cloudflare-environment`. */
export const WorkersEnvironment = Schema.Literals(['production', 'preview'])

const WorkersFields = {
  id: Schema.String,
  accountId: Schema.String,
  workerName: Schema.String
}

/**
 * Where a Cloudflare Workers deployment lives. `id` is a preview deployment's
 * id, or a production deploy's version id; `previewId` is the Preview a
 * preview deployment belongs to. A preview payload without one is invalid,
 * so its row fails alone rather than the delete reaching it.
 *
 * It has no `projectName`, so a delete action released before Workers support
 * rejects it as an invalid payload instead of calling the Pages API with it.
 */
export const WorkersCloudflare = Schema.Union([
  Schema.Struct({
    ...WorkersFields,
    environment: Schema.Literal('preview'),
    previewId: Schema.String
  }),
  Schema.Struct({...WorkersFields, environment: Schema.Literal('production')})
])

/**
 * The current payload shape, written by `createGitHubDeployment`. Pages comes
 * first in the union: a Pages payload has no `workerName`, a Workers one no
 * `projectName`, so each decodes as exactly one member.
 */
export const PayloadV2 = Schema.Struct({
  url: Schema.String,
  commentId: CommentId,
  cloudflare: Schema.Union([PagesCloudflare, WorkersCloudflare])
})

export type PayloadGithubDeploymentV1 = typeof PayloadV1.Type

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

export type PayloadGithubDeploymentV2 = typeof PayloadV2.Type

export type WorkersCloudflare = typeof WorkersCloudflare.Type

/** Narrows a payload's `cloudflare` to the Workers member. */
export const isWorkersCloudflare = (
  cloudflare: PayloadGithubDeploymentV2['cloudflare']
): cloudflare is WorkersCloudflare => 'workerName' in cloudflare
