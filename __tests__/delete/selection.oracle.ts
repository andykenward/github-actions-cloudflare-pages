/**
 * This oracle owns the delete action's choice of which GitHub deployments of
 * a branch to delete and which to keep, given what GitHub lists and the
 * `keep-latest`, `cloudflare-product` and `github-environment` inputs. It is
 * checked on the requests `run` in `src/delete/main.ts` sends and the lines
 * it logs, and owns `runDeploymentsToDelete`, `runLogSelection`, `runList`,
 * `payloadProduct` and, with `deploy.oracle.ts`, `isForkEvent`.
 *
 * ```ts
 * // main, newest first: Pages P3, Workers W2, Pages P2, Workers W1, Pages P1
 * run({'keep-latest': 1}) // → deletes W1, P2, P1; keeps P3 and W2
 * run({'keep-latest': 1}) // with a GitHub Pages deploy listed newest → still keeps P3, never touches it, passes
 *                         // → logs "delete - Skipping 1 deployments the deploy actions didn't make"
 * run({'keep-latest': 1}) // with a preview listed newest → still keeps the newest production deployment
 * run({'keep-latest': 1}) // with P2 listed twice → deletes P2 once
 * run({}) // 1,200 due → deletes the oldest 500 and warns; re-runs end at keep-latest of each
 * ```
 *
 * On `main`, `keep-latest` is the only thing between a cleanup job and the
 * live production deployment. So what decides "the newest N"? Not the
 * listing's first N: GitHub lists every deployment on the branch, including
 * ones another tool made (GitHub Pages, Vercel) and previews recorded on
 * `main` (earlier versions deployed a fork pull request under the fork's
 * branch name). None of those may take a slot.
 *
 * Three parts decide the answer. The window is the newest `keep-latest`
 * distinct deployments of one group, a group being one Cloudflare product
 * (Pages or Workers) in one GitHub Environment. The listing is what GitHub
 * returns, newest first, 100 a page: a deploy that lands while it is read
 * shifts the later pages, so a deployment can be listed twice. The cap is
 * the 500 deletions one run makes, taken from the oldest end.
 *
 * The laws, each checked on every run of a history: the first, and the re-runs
 * that follow until one deletes nothing. The kept window: for every listing,
 * the action never deletes, on GitHub or on Cloudflare (a Workers Preview
 * deleted whole takes what is in it), a deployment in its group's window, one
 * of a product `cloudflare-product` leaves out, or one whose payload it didn't
 * write ("Number of the newest deployments of each Cloudflare product (Pages,
 * Workers) to keep", delete/README.md, Inputs). The rest go: every other
 * deployment it made, of a selected product, is deleted exactly once, on GitHub
 * and, except a Workers production version, on Cloudflare; with more than 500
 * due, the oldest 500, and a warning with the count ("A run deletes at most 500
 * deployments, oldest first"). The step passes when every request succeeds, and
 * says "No deployments to delete" when none is due. Re-running on what is left
 * ends at each group's window plus everything not this action's to delete, and
 * a run then deletes nothing. It says what it skipped: another tool's
 * deployments are counted in one log line, each once however often it is
 * listed; a payload of the action's shape that doesn't decode is named in a
 * warning instead, the first 10 by name. It says what it keeps: with anything
 * listed and `keep-latest` above 0, one line states the window. A Workers
 * Preview goes whole only when this run deletes all of it, or at `keep-latest`
 * 0 with no `github-environment`, and each one that goes is named in the log. A
 * refused deletion fails the step, after the other deletions and a job summary
 * row for each, ❌ with its error for the refused one; a PR comment that can't
 * be deleted leaves its row ✅, with the reason. Deletions run 5 at a time.
 * (Decision by Andy Kenward, GitHub andykenward, 2026-12-18, as are the
 * per-environment window, the skip, the single deletion, the log lines, the
 * malformed-payload warning and its cap; the failure is also the README's
 * flowchart.) A `pull_request` or `workflow_run` whose commit is in another
 * repository deletes nothing and warns once: that repository chose the branch's
 * name (Decision by Andy Kenward, GitHub andykenward, 2026-12-22: forks are not
 * supported). One for this repository's own commit deletes as a dispatch does.
 * The edges: exactly 500 due is no warning; 501 is. The rest law's exact
 * deletions imply the window law; the window law stays apart so a failure names
 * the deployment that had to stay.
 *
 * How the oracle knows. A history is what GitHub holds for the branch (a few
 * recent deployments, an older run of a repeating pattern up to 620 long,
 * deploys that land before page 2 is read), the three inputs, and up to two
 * deletions the stand-in refuses in the first run, on Cloudflare, on GitHub, or
 * only the PR comment. Payloads come in every form the action reads: Pages V2
 * and legacy V1, Workers production and preview, each as an object or as its
 * JSON string, with or without a PR comment. Payloads it didn't write come in
 * several forms too: empty (GitHub Pages), another tool's keys, `null`, plain
 * text, an empty string, and near misses of the action's own shapes, an empty
 * id or name among them. The model groups each deployment by the product and
 * environment the history gave it, never by its payload, and simulates each run
 * on what GitHub still holds: the first run sees each deployment once, in the
 * order GitHub held them before the listing began, because a deploy that lands
 * mid-listing only repeats deployments on later pages, never hides one; a
 * re-run sees what is left, landed deploys included. The driver runs the real
 * `run` and `DeleteLayer` against a stand-in GitHub and Cloudflare that
 * remember deletions: deleting something twice gets the not-found answer each
 * API gives. They accept only requests with the token, the `INACTIVE` status
 * for the deployment, its comment when the payload records one, and `force` on
 * a Pages deletion. The driver records, per run, every deactivate-and-delete
 * mutation, every Cloudflare deletion request and every Cloudflare deployment
 * gone, a whole Preview's included, the deletions in flight, the step's result
 * or failure message, the summary's rows, the warnings and the log lines,
 * reading the log through a stand-in `@actions/core` `info` and `warning`.
 * Every run is a dispatch of `main`, except in the fork law's histories: a
 * listing with a `pull_request` or `workflow_run` whose head is a `main` in
 * this repository, a stranger's fork, the parent, a fork with the same owner,
 * or a repository that is gone.
 *
 * Limits. "Newest" is GitHub's listing order: the code doesn't sort, and the
 * oracle serves newest-first listings only. Each law's `limits` says what
 * else its histories leave out.
 */

import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'

import * as core from '@actions/core'
import {differs, oracleProperty, pass} from '@tanstack/oracles'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import fc from 'fast-check'
import {vi} from 'vitest'

// The log is read from these, not from stdout: the test runner reads stdout
// too, and a run must not take it away.
vi.mock(import('@actions/core'), async importOriginal => {
  const original = await importOriginal()
  return {...original, info: vi.fn(), warning: vi.fn(), error: vi.fn()}
})

// --- Histories ---------------------------------------------------------------

/** A payload the deploy actions didn't write, in each form GitHub can hold. */
type Foreign =
  | 'foreign-empty'
  | 'foreign-other'
  | 'foreign-null'
  | 'foreign-text'
  | 'foreign-blank'
  | 'near-pages'
  | 'near-v1'
  | 'near-workers'
  | 'empty-pages'
  | 'empty-v1'
  | 'empty-workers'
type Kind =
  | 'pages'
  | 'pages-v1'
  | 'workers-production'
  | 'workers-preview'
  | Foreign
/**
 * GitHub Environment names are case-insensitive, so `Production` is the
 * environment `production` too.
 */
type Environment =
  | 'production'
  | 'Production'
  | 'preview'
  | 'PREVIEW'
  | 'staging'
/** `asJson`: GitHub returns the payload as the JSON string it stored. */
/** The two Workers Previews a branch's preview deployments can be in. */
type PreviewName = 'a' | 'b'
/**
 * `preview`: the Preview a Workers preview deployment is in (`a` when
 * absent); ignored for every other kind.
 */
type Entry = {
  kind: Kind
  environment: Environment
  asJson: boolean
  preview?: PreviewName
  /** The payload records a PR comment, which the deletion deletes too. */
  comment?: boolean
}

/**
 * What a Preview holds besides this branch's deployments, all older than them
 * unless `elsewhereNewer`: deployments GitHub has no record of
 * (`untracked`), ones GitHub records under another branch (`elsewhere`,
 * through the workers action's `branch` input), and ones it records under a
 * branch since deleted (`deletedBranch`, a `null` ref).
 */
type PreviewExtras = {
  untracked: number
  elsewhere: number
  deletedBranch: number
  elsewhereNewer: boolean
}

/**
 * Where a deletion is refused: on Cloudflare, on GitHub's status update, or
 * only the PR comment's deletion, after the status and the deletion went.
 */
type Refusal = 'cloudflare' | 'github' | 'comment'

type History = {
  /** The newest deployments on the branch, newest first. */
  recent: Array<Entry>
  /** Older ones: `count` deployments repeating `pattern`. */
  older: {count: number; pattern: Array<Entry>}
  /** Deploys that land after page 1 is read and before page 2 is. */
  landsBeforePage2: Array<Entry>
  keepLatest: number
  product: 'both' | 'pages' | 'workers'
  environmentInput: 'none' | Environment
  /**
   * Deletions the stand-in refuses in the first run only, as an outage would:
   * the deployment at `position` (of all GitHub holds, modulo their number)
   * is refused on Cloudflare or on GitHub. Re-runs succeed.
   */
  refusals: Array<{position: number; at: Refusal}>
  previews: Record<PreviewName, PreviewExtras>
}

const FOREIGN: ReadonlyArray<Foreign> = [
  'foreign-empty',
  'foreign-other',
  'foreign-null',
  'foreign-text',
  'foreign-blank',
  'near-pages',
  'near-v1',
  'near-workers',
  'empty-pages',
  'empty-v1',
  'empty-workers'
]

const entry = fc.record(
  {
    kind: fc.oneof(
      {
        arbitrary: fc.constantFrom<Kind>(
          'pages',
          'pages-v1',
          'workers-production',
          'workers-preview'
        ),
        weight: 4
      },
      {arbitrary: fc.constantFrom<Kind>(...FOREIGN), weight: 1}
    ),
    environment: fc.constantFrom<Environment>(
      'production',
      'Production',
      'preview',
      'PREVIEW',
      'staging'
    ),
    asJson: fc.boolean(),
    preview: fc.constantFrom<PreviewName>('a', 'b'),
    comment: fc.boolean()
  },
  {requiredKeys: ['kind', 'environment', 'asJson']}
)

const previewExtras = fc.record({
  // Up to the 100 a Preview holds, with this branch's newest deployment.
  untracked: fc.oneof(
    {arbitrary: fc.integer({min: 0, max: 3}), weight: 6},
    {arbitrary: fc.integer({min: 94, max: 99}), weight: 1}
  ),
  elsewhere: fc.integer({min: 0, max: 2}),
  deletedBranch: fc.integer({min: 0, max: 2}),
  elsewhereNewer: fc.boolean()
})

const arbitrary: fc.Arbitrary<History> = fc.record({
  recent: fc.array(entry, {maxLength: 10}),
  older: fc.record({
    // Mostly small; past one page (100) for the shifted listing; past the
    // 500 cap, rarely, since each such history makes 500 requests.
    count: fc.oneof(
      {arbitrary: fc.integer({min: 0, max: 12}), weight: 12},
      {arbitrary: fc.integer({min: 95, max: 130}), weight: 3},
      {arbitrary: fc.integer({min: 500, max: 620}), weight: 1}
    ),
    pattern: fc.array(entry, {minLength: 1, maxLength: 3})
  }),
  landsBeforePage2: fc.array(entry, {maxLength: 2}),
  keepLatest: fc.oneof(
    {arbitrary: fc.integer({min: 0, max: 3}), weight: 8},
    {arbitrary: fc.integer({min: 95, max: 130}), weight: 2},
    // Up to the input's maximum, which keeps everything these histories hold.
    {arbitrary: fc.integer({min: 600, max: 10_000}), weight: 1}
  ),
  product: fc.constantFrom<History['product']>('both', 'pages', 'workers'),
  environmentInput: fc.constantFrom<History['environmentInput']>(
    'none',
    'production',
    'preview',
    'staging'
  ),
  refusals: fc.array(
    fc.record({
      position: fc.nat({max: 699}),
      at: fc.constantFrom<Refusal>('cloudflare', 'github', 'comment')
    }),
    {maxLength: 2}
  ),
  previews: fc.record({a: previewExtras, b: previewExtras})
})

// --- The stand-in GitHub's holdings ------------------------------------------

type Deployment = Entry & {id: string}

/** What GitHub holds for the branch, newest first, before and after page 1. */
const githubStates = (
  history: History
): {before: Array<Deployment>; after: Array<Deployment>} => {
  const recent = history.recent.map((value, index) => ({
    ...value,
    id: `R${index}`
  }))
  const older = Array.from({length: history.older.count}, (_unused, index) => ({
    ...history.older.pattern[index % history.older.pattern.length]!,
    id: `O${index}`
  }))
  const before = [...recent, ...older]
  const landed = history.landsBeforePage2.map((value, index) => ({
    ...value,
    id: `N${index}`
  }))
  return {before, after: [...landed, ...before]}
}

const PER_PAGE = 100

const listedIn = (
  environmentInput: History['environmentInput'],
  state: ReadonlyArray<Deployment>
) =>
  environmentInput === 'none'
    ? state
    : state.filter(({environment}) => environment === environmentInput)

// --- The model ---------------------------------------------------------------

/** What one run must do. */
type ExpectedRun = {
  /** Ids it must not delete: its listing less what is due. */
  protected: Array<string>
  /** The Cloudflare deployments of those, which must stay on Cloudflare too. */
  protectedCloudflare: Array<string>
  /** Each GitHub deployment it deletes, once, sorted. */
  githubDeleted: Array<string>
  /** Each Cloudflare deployment it deletes, once, sorted. */
  cloudflareDeleted: Array<string>
  capWarning: Array<string>
  /** The line that counts another tool's deployments, once each, if any. */
  skipLog: Array<string>
  /** The warning that names deployments with a malformed payload of the action's shape. */
  malformedWarning: Array<string>
  /** The line that states the window, if anything is listed. */
  keepLog: Array<string>
  /** `passed`, or the message the step fails with. */
  step: string
  nothingDue: boolean
  /** The job summary's rows, each `[id, ✅ or ❌, environment, url]`, sorted. */
  rows: Array<Array<string>>
  /** The Workers Previews it deletes whole, sorted. */
  previewsDeleted: Array<string>
  /** Rows deleted whose PR comment's deletion was refused, sorted. */
  commentFailed: Array<string>
  /** The warning for each Preview it keeps, sorted. */
  previewKept: Array<string>
}

type Expected = {
  runs: Array<ExpectedRun>
  /** What GitHub holds once a re-run deletes nothing more. */
  remaining: Array<string>
  reach: Array<string>
}

const DELETE_COUNT_MAX = 500

/** Re-runs after the first, at most: enough for 620 due, plus one that deletes nothing. */
const RERUN_COUNT_MAX = 4

const PRODUCTS: Record<Kind, 'pages' | 'workers' | undefined> = {
  pages: 'pages',
  'pages-v1': 'pages',
  'workers-production': 'workers',
  'workers-preview': 'workers',
  'foreign-empty': undefined,
  'foreign-other': undefined,
  'foreign-null': undefined,
  'foreign-text': undefined,
  'foreign-blank': undefined,
  'near-pages': undefined,
  'near-v1': undefined,
  'near-workers': undefined,
  'empty-pages': undefined,
  'empty-v1': undefined,
  'empty-workers': undefined
}

/**
 * The Cloudflare deployment the action deletes: Pages and Workers preview
 * ones. A Workers production version stays ("What it deletes").
 */
const CLOUDFLARE_PREFIXES: Partial<Record<Kind, string>> = {
  pages: 'cf-',
  'pages-v1': 'cf-',
  'workers-preview': 'wk-'
}

const cloudflareId = ({id, kind}: Deployment): string | undefined => {
  const prefix = CLOUDFLARE_PREFIXES[kind]
  return prefix === undefined ? undefined : `${prefix}${id}`
}

type Rules = {
  /** The product a deployment counts toward, if any. */
  productOf: (deployment: Deployment) => 'pages' | 'workers' | undefined
  /** The group a deployment is counted in. */
  groupOf: (deployment: Deployment) => string
}

const RULES: Rules = {
  productOf: ({kind}) => PRODUCTS[kind],
  groupOf: ({kind, environment}) =>
    `${PRODUCTS[kind]} ${environment.toLowerCase()}`
}

/**
 * What is due in a listing of distinct deployments, newest first: every
 * group's deployments past its first `keepLatest`, of a selected product,
 * in listing order (oldest last).
 */
const dueIn = (
  history: Pick<History, 'keepLatest' | 'product'>,
  listing: ReadonlyArray<Deployment>,
  rules = RULES
): Array<Deployment> => {
  const groups = new Map<string, Array<Deployment>>()
  for (const deployment of listing) {
    if (rules.productOf(deployment) !== undefined) {
      const group = rules.groupOf(deployment)
      groups.set(group, [...(groups.get(group) ?? []), deployment])
    }
  }
  const pastWindow = new Set(
    [...groups.values()].flatMap(members =>
      members.slice(history.keepLatest).map(({id}) => id)
    )
  )
  return listing.filter(
    deployment =>
      pastWindow.has(deployment.id) &&
      (history.product === 'both' ||
        history.product === rules.productOf(deployment))
  )
}

const sorted = (values: Iterable<string>) => [...values].toSorted()

/** The url every payload records, the summary's Environment Url. */
const urlOf = ({id}: Deployment) => `https://${id.toLowerCase()}.example.dev`

/** The ids a malformed-payload warning names at most. */
const MALFORMED_ID_COUNT_MAX = 10

/**
 * A payload of the action's own shape (a `cloudflare` or `cloudflareId`
 * key) that doesn't decode: skipped like another tool's, but with a warning.
 */
const isMalformed = ({kind}: Deployment) => NEAR[kind] !== undefined

const isForeign = (deployment: Deployment) =>
  PRODUCTS[deployment.kind] === undefined

/**
 * Where a deletion is refused, if it is: a Cloudflare refusal needs a
 * Cloudflare request, which a Workers production version never gets, and a
 * comment refusal needs a comment.
 */
const refusedAt = (
  refused: ReadonlyMap<string, Refusal>,
  deployment: Deployment
): Refusal | undefined => {
  const at = refused.get(deployment.id)
  const reached =
    at === 'cloudflare'
      ? cloudflareId(deployment) !== undefined
      : at !== 'comment' || deployment.comment === true
  return reached ? at : undefined
}

/**
 * Whether a refusal fails the row: the status update, or Cloudflare. A refused
 * comment deletion comes after the deployment is gone, so the row succeeds.
 */
const fails = (at: Refusal | undefined) =>
  at === 'cloudflare' || at === 'github'

const expectRun = (
  history: History,
  {listing, due, refused, previews}: SimulatedRun
): ExpectedRun => {
  const deleted = due.slice(-DELETE_COUNT_MAX)
  const failed = deleted.filter(deployment =>
    fails(refusedAt(refused, deployment))
  )
  // Refused on Cloudflare, a deletion never reaches GitHub.
  const toGitHub = deleted.filter(
    deployment => refusedAt(refused, deployment) !== 'cloudflare'
  )
  const dueIds = new Set(due.map(({id}) => id))
  const skippedCount = listing.filter(
    deployment => isForeign(deployment) && !isMalformed(deployment)
  ).length
  const malformed = listing.filter(deployment => isMalformed(deployment))
  return {
    protected: sorted(
      listing.filter(({id}) => !dueIds.has(id)).map(({id}) => id)
    ),
    protectedCloudflare: sorted(
      listing.flatMap(deployment =>
        dueIds.has(deployment.id) ? [] : (cloudflareId(deployment) ?? [])
      )
    ),
    githubDeleted: sorted(toGitHub.map(({id}) => id)),
    cloudflareDeleted: sorted(
      deleted.flatMap(deployment => cloudflareId(deployment) ?? [])
    ),
    capWarning:
      due.length > DELETE_COUNT_MAX
        ? [
            `delete - Deleting the oldest ${DELETE_COUNT_MAX} of ${due.length} deployments; re-run to delete the rest`
          ]
        : [],
    skipLog:
      skippedCount > 0
        ? [
            `delete - Skipping ${skippedCount} deployments the deploy actions didn't make`
          ]
        : [],
    malformedWarning:
      malformed.length > 0
        ? [
            `delete - Skipping ${malformed.length} deployments whose payload looks like the deploy actions' but isn't valid: ${malformed
              .slice(0, MALFORMED_ID_COUNT_MAX)
              .map(({id}) => id)
              .join(
                ', '
              )}${malformed.length > MALFORMED_ID_COUNT_MAX ? ', …' : ''}`
          ]
        : [],
    keepLog:
      listing.length > 0 && history.keepLatest > 0
        ? [
            `delete - Keeping latest ${history.keepLatest} deployments of each Cloudflare product in each GitHub Environment`
          ]
        : [],
    step:
      failed.length > 0
        ? `delete - ${failed.length} of ${deleted.length} deployments failed to delete; see the job summary for details`
        : 'passed',
    nothingDue: due.length === 0,
    rows: deleted
      .map(deployment => [
        deployment.id,
        fails(refusedAt(refused, deployment)) ? '❌' : '✅',
        deployment.environment,
        urlOf(deployment)
      ])
      .toSorted((left, right) => left[0]!.localeCompare(right[0]!)),
    previewsDeleted: sorted(previews.previewsDeleted),
    commentFailed: sorted(
      deleted
        .filter(deployment => refusedAt(refused, deployment) === 'comment')
        .map(({id}) => id)
    ),
    previewKept: sorted(previews.previewKept)
  }
}

type SimulatedRun = {
  listing: ReadonlyArray<Deployment>
  due: Array<Deployment>
  /** The deletions refused in this run, and where. */
  refused: ReadonlyMap<string, Refusal>
  previews: PreviewRun
}

/** The most deployments Cloudflare keeps in one Preview, deleting the oldest past it. */
const PREVIEW_DEPLOYMENT_COUNT_MAX = 100

const PREVIEW_NAMES: ReadonlyArray<PreviewName> = ['a', 'b']

const previewOf = (deployment: Deployment): PreviewName =>
  deployment.preview ?? 'a'

const previewIdOf = (name: PreviewName) => `preview-${name}`

/** A Preview as Cloudflare holds it: its deployments' ids, newest first. */
type PreviewHolding = {holdings: Array<string>; deleted: boolean}

/** The ids of a Preview's extras, as `wk-<kind><preview><index>`. */
const extraIds = (name: PreviewName, kind: 'E' | 'D' | 'U', count: number) =>
  Array.from({length: count}, (_unused, index) => `wk-${kind}${name}${index}`)

/**
 * Each Preview before the first run, newest first: this branch's Workers
 * preview deployments in it (landed ones too), another branch's (newer or
 * older), then those GitHub has no record of, up to the 100 it holds.
 */
const previewsAtStart = (
  history: History,
  states: {after: ReadonlyArray<Deployment>}
): Map<PreviewName, PreviewHolding> =>
  new Map(
    PREVIEW_NAMES.map(name => {
      const extras = history.previews[name]
      const elsewhere = extraIds(name, 'E', extras.elsewhere)
      const older = [
        ...extraIds(name, 'D', extras.deletedBranch),
        ...extraIds(name, 'U', extras.untracked)
      ]
      const room =
        PREVIEW_DEPLOYMENT_COUNT_MAX - elsewhere.length - older.length
      const ours = states.after
        .filter(
          deployment =>
            deployment.kind === 'workers-preview' &&
            previewOf(deployment) === name
        )
        .map(({id}) => `wk-${id}`)
        .slice(0, room)
      const holdings = extras.elsewhereNewer
        ? [...elsewhere, ...ours, ...older]
        : [...ours, ...elsewhere, ...older]
      return [name, {holdings, deleted: false}] as const
    })
  )

/** What one run does to the Previews, and why. */
type PreviewRun = {
  previewsDeleted: Array<string>
  /** The warning for each Preview kept because its latest can't go alone. */
  previewKept: Array<string>
  events: Array<{
    outcome: 'deleted' | 'kept'
    holdingCount: number
    untracked: boolean
    elsewhere: boolean
    /** Something of this branch's that the run doesn't delete is in it. */
    ours: boolean
  }>
}

/**
 * One run's effect on the Previews. Deleting a Preview's latest deployment is
 * refused (`10339`); the action then deletes the whole Preview when every
 * other deployment in it is one this run deletes, or always with keep-latest
 * 0 and no github-environment. Otherwise it keeps the Preview, with a warning
 * naming its latest.
 */
const previewRun = (
  history: History,
  previews: Map<PreviewName, PreviewHolding>,
  deletes: ReadonlyArray<Deployment>,
  refused: ReadonlyMap<string, Refusal>
): PreviewRun => {
  const deleting = new Set(
    deletes.flatMap(deployment =>
      PRODUCTS[deployment.kind] === 'workers' ? [`wk-${deployment.id}`] : []
    )
  )
  const run: PreviewRun = {previewsDeleted: [], previewKept: [], events: []}
  for (const name of PREVIEW_NAMES) {
    const preview = previews.get(name)!
    const reaching = new Set(
      deletes
        .filter(
          deployment =>
            deployment.kind === 'workers-preview' &&
            previewOf(deployment) === name &&
            refusedAt(refused, deployment) !== 'cloudflare'
        )
        .map(({id}) => `wk-${id}`)
    )
    const latest = preview.holdings[0]
    if (preview.deleted || latest === undefined || !reaching.has(latest)) {
      preview.holdings = preview.holdings.filter(id => !reaching.has(id))
      continue
    }
    const others = preview.holdings.filter(id => !deleting.has(id))
    const extras = history.previews[name]
    const elsewhere = new Set(extraIds(name, 'E', extras.elsewhere))
    const untracked = new Set([
      ...extraIds(name, 'D', extras.deletedBranch),
      ...extraIds(name, 'U', extras.untracked)
    ])
    // Only a run told to delete every deployment of the branch, in every
    // environment, may take what else is in the Preview.
    const blocking =
      history.keepLatest === 0 && history.environmentInput === 'none'
        ? []
        : others
    const event = {
      holdingCount: preview.holdings.length,
      untracked: others.some(id => untracked.has(id)),
      elsewhere: others.some(id => elsewhere.has(id)),
      ours: others.some(id => !untracked.has(id) && !elsewhere.has(id))
    }
    if (blocking.length > 0) {
      run.previewKept.push(
        `Cloudflare Workers Preview ${previewIdOf(name)} kept: it has deployments this run doesn't delete, so its latest, ${latest}, stays on Cloudflare`
      )
      run.events.push({outcome: 'kept', ...event})
      preview.holdings = preview.holdings.filter(
        id => id === latest || !reaching.has(id)
      )
    } else {
      run.previewsDeleted.push(previewIdOf(name))
      run.events.push({outcome: 'deleted', ...event})
      preview.holdings = []
      preview.deleted = true
    }
  }
  return run
}

/** The first run's refusals, by deployment id. */
const refusedIn = (
  history: History,
  states: {after: ReadonlyArray<Deployment>}
): Map<string, Refusal> =>
  states.after.length === 0
    ? new Map()
    : new Map(
        history.refusals.map(({position, at}) => [
          states.after[position % states.after.length]!.id,
          at
        ])
      )

/** Each run on what GitHub still holds: the first, then re-runs until one deletes nothing. */
const simulate = (history: History) => {
  const states = githubStates(history)
  const runs: Array<SimulatedRun> = []
  let deleted = new Set<string>()
  const previews = previewsAtStart(history, states)
  for (let index = 0; index <= RERUN_COUNT_MAX; index++) {
    const state = index === 0 ? states.before : states.after
    const listing = listedIn(
      history.environmentInput,
      state.filter(({id}) => !deleted.has(id))
    )
    const due = dueIn(history, listing)
    const refused =
      index === 0 ? refusedIn(history, states) : new Map<string, Refusal>()
    runs.push({
      listing,
      due,
      refused,
      previews: previewRun(
        history,
        previews,
        due.slice(-DELETE_COUNT_MAX),
        refused
      )
    })
    // A refused deletion leaves the deployment on GitHub, for a re-run.
    deleted = new Set([
      ...deleted,
      ...due
        .slice(-DELETE_COUNT_MAX)
        .filter(deployment => !fails(refusedAt(refused, deployment)))
        .map(({id}) => id)
    ])
    if (index > 0 && due.length === 0) {
      break
    }
  }
  return {states, runs, deleted}
}

/**
 * The first run's listing as the stand-in serves it, duplicates included.
 * Reach reads it; the model's predictions don't.
 */
const servedListing = (history: History) => {
  const states = githubStates(history)
  const pageCount = Math.ceil(states.after.length / PER_PAGE) + 1
  const listing: Array<Deployment> = []
  for (let page = 1; page <= pageCount; page++) {
    const served = githubPage(history.environmentInput, page, states)
    listing.push(...served.items)
    if (!served.more) {
      break
    }
  }
  return listing
}

/** Whether a rule other than the law's would change what the first run deletes. */
const ruleMatters = (
  history: History,
  listing: ReadonlyArray<Deployment>,
  rival: Partial<Rules> & {product?: History['product']}
) => {
  const ids = (due: ReadonlyArray<Deployment>) =>
    sorted(due.slice(-DELETE_COUNT_MAX).map(({id}) => id)).join(',')
  return (
    ids(dueIn(history, listing)) !==
    ids(
      dueIn({...history, product: rival.product ?? history.product}, listing, {
        ...RULES,
        ...rival
      })
    )
  )
}

const asPages = (deployment: Deployment, counted: (kind: Kind) => boolean) =>
  counted(deployment.kind) ? 'pages' : PRODUCTS[deployment.kind]

const NEAR: Partial<Record<Kind, 'pages' | 'workers'>> = {
  'near-pages': 'pages',
  'near-v1': 'pages',
  'near-workers': 'workers',
  'empty-pages': 'pages',
  'empty-v1': 'pages',
  'empty-workers': 'workers'
}

/** Rules that count the kinds `counted` picks as Pages. */
const asForeignPages = (counted: (kind: Kind) => boolean): Partial<Rules> => ({
  productOf: deployment => asPages(deployment, counted),
  groupOf: deployment =>
    `${asPages(deployment, counted)} ${deployment.environment}`
})

/** The Preview states the runs enter. */
const previewReach = (
  history: History,
  runs: ReturnType<typeof simulate>['runs']
): Array<[string, boolean]> => {
  const events = runs.flatMap(run => run.previews.events)
  const deleted = events.filter(({outcome}) => outcome === 'deleted')
  const kept = events.filter(({outcome}) => outcome === 'kept')
  return [
    ['a Preview deleted whole', deleted.length > 0],
    [
      'a Preview deleted with deployments GitHub has no record of',
      history.keepLatest === 0 && deleted.some(({untracked}) => untracked)
    ],
    [
      'a Preview at its 100-deployment limit deleted whole',
      deleted.some(
        ({holdingCount}) => holdingCount === PREVIEW_DEPLOYMENT_COUNT_MAX
      )
    ],
    [
      "a Preview deleted with another branch's deployments",
      history.keepLatest === 0 && deleted.some(({elsewhere}) => elsewhere)
    ],
    [
      'a Preview deleted whole, keep-latest above 0',
      history.keepLatest > 0 && deleted.length > 0
    ],
    [
      'a Preview kept, keep-latest above 0',
      history.keepLatest > 0 && kept.length > 0
    ],
    [
      'a Preview at its 100-deployment limit deleted whole, keep-latest above 0',
      history.keepLatest > 0 &&
        deleted.some(
          ({holdingCount}) => holdingCount === PREVIEW_DEPLOYMENT_COUNT_MAX
        )
    ],
    [
      "a Preview kept for this branch's deployment",
      kept.some(({ours}) => ours)
    ],
    [
      'a Preview kept at keep-latest 0, github-environment set',
      history.keepLatest === 0 &&
        history.environmentInput !== 'none' &&
        kept.length > 0
    ]
  ]
}

const reachOf = (
  history: History,
  runs: ReturnType<typeof simulate>['runs']
): Array<string> => {
  const first = runs[0]!
  const served = servedListing(history)
  const firstDeletes = first.due.slice(-DELETE_COUNT_MAX)
  const firstDeleted = new Set(
    first.due.slice(-DELETE_COUNT_MAX).map(({id}) => id)
  )
  const owned = first.listing.filter(deployment => !isForeign(deployment))
  const servedIds = served.map(({id}) => id)
  const twice = new Set(
    servedIds.filter((id, index) => servedIds.indexOf(id) !== index)
  )
  // The window counted over the served listing, a twice-listed deployment
  // counted twice, then deduplicated.
  const countedTwice = new Set(dueIn(history, served).map(({id}) => id))
  const states: Array<[string, boolean]> = [
    [
      'another tool in the window',
      ruleMatters(
        history,
        first.listing,
        asForeignPages(kind => kind === 'foreign-empty')
      )
    ],
    [
      'a non-empty foreign payload in the window',
      ruleMatters(
        history,
        first.listing,
        asForeignPages(
          kind => PRODUCTS[kind] === undefined && kind !== 'foreign-empty'
        )
      )
    ],
    [
      'a near miss in the window',
      ruleMatters(history, first.listing, {
        productOf: deployment =>
          PRODUCTS[deployment.kind] ?? NEAR[deployment.kind],
        groupOf: deployment =>
          `${PRODUCTS[deployment.kind] ?? NEAR[deployment.kind]} ${deployment.environment}`
      })
    ],
    [
      'two environments, one product',
      ruleMatters(history, first.listing, {
        groupOf: deployment => String(PRODUCTS[deployment.kind])
      })
    ],
    ['listed twice and due', [...twice].some(id => firstDeleted.has(id))],
    [
      'listed twice inside a window',
      sorted(countedTwice).join(',') !==
        sorted(first.due.map(({id}) => id)).join(',')
    ],
    [
      'another tool listed twice',
      served.some(
        deployment => isForeign(deployment) && twice.has(deployment.id)
      )
    ],
    [
      'a malformed payload listed twice',
      served.some(
        deployment => isMalformed(deployment) && twice.has(deployment.id)
      )
    ],
    [
      'an empty id in a Workers production payload',
      first.listing.some(
        ({kind, environment}) =>
          kind === 'empty-workers' && environment.toLowerCase() === 'production'
      )
    ],
    [
      'a PR comment deletion refused',
      firstDeletes.some(
        deployment => refusedAt(first.refused, deployment) === 'comment'
      )
    ],
    ['over the cap', first.due.length > DELETE_COUNT_MAX + 1],
    ['one over the cap', first.due.length === DELETE_COUNT_MAX + 1],
    ['at the cap', first.due.length === DELETE_COUNT_MAX],
    ['nothing due', first.due.length === 0 && owned.length > 0],
    [
      'one product selected',
      history.product !== 'both' &&
        ruleMatters(history, first.listing, {product: 'both'})
    ],
    [
      'environment input set',
      history.environmentInput !== 'none' &&
        githubStates(history).before.length > first.listing.length
    ],
    ['a re-run deletes more', runs.slice(1).some(({due}) => due.length > 0)],
    [
      'a deletion refused on Cloudflare',
      firstDeletes.some(
        deployment => refusedAt(first.refused, deployment) === 'cloudflare'
      )
    ],
    ...previewReach(history, runs),
    [
      'one environment listed in two cases',
      new Set(
        first.listing
          .filter(({kind}) => kind === 'pages')
          .filter(({environment}) => environment.toLowerCase() === 'production')
          .map(({environment}) => environment)
      ).size > 1
    ],
    [
      'ten malformed payloads listed',
      first.listing.filter(deployment => isMalformed(deployment)).length ===
        MALFORMED_ID_COUNT_MAX
    ],
    [
      'more than ten malformed payloads listed',
      first.listing.filter(deployment => isMalformed(deployment)).length >
        MALFORMED_ID_COUNT_MAX
    ],
    [
      'a deletion refused on GitHub',
      firstDeletes.some(
        deployment => refusedAt(first.refused, deployment) === 'github'
      )
    ]
  ]
  return states.filter(([, entered]) => entered).map(([name]) => name)
}

const model = (history: History): Expected => {
  const {states, runs, deleted} = simulate(history)
  return {
    runs: runs.map(run => expectRun(history, run)),
    remaining: sorted(
      states.after.filter(({id}) => !deleted.has(id)).map(({id}) => id)
    ),
    reach: reachOf(history, runs)
  }
}

// --- The stand-in GitHub listing ---------------------------------------------

/**
 * Page `page` (from 1) as the stand-in serves it, and whether another follows:
 * page 1 from what GitHub held before the listing began, later pages from what
 * it holds after the landed deploys.
 */
const githubPage = (
  environmentInput: History['environmentInput'],
  page: number,
  states: {before: ReadonlyArray<Deployment>; after: ReadonlyArray<Deployment>}
): {items: Array<Deployment>; more: boolean} => {
  const state = listedIn(
    environmentInput,
    page === 1 ? states.before : states.after
  )
  return {
    items: state.slice((page - 1) * PER_PAGE, page * PER_PAGE),
    more: state.length > page * PER_PAGE
  }
}

// --- The driver --------------------------------------------------------------

const payload = (deployment: Deployment): unknown =>
  deployment.asJson
    ? JSON.stringify(payloadObject(deployment))
    : payloadObject(deployment)

const pagesCloudflare = (deployment: Deployment) => ({
  id: `cf-${deployment.id}`,
  accountId: 'account',
  projectName: 'project'
})

const workersCloudflare = (deployment: Deployment) => ({
  id: `wk-${deployment.id}`,
  accountId: 'account',
  workerName: 'worker'
})

/** One of `fields`, picked by the deployment's id. */
const emptyField = (deployment: Deployment, fields: ReadonlyArray<string>) =>
  fields[
    [...deployment.id].reduce((sum, char) => sum + char.codePointAt(0)!, 0) %
      fields.length
  ]!

const PAYLOADS: Record<Kind, (deployment: Deployment, url: string) => unknown> =
  {
    pages: (deployment, url) => ({
      url,
      cloudflare: pagesCloudflare(deployment)
    }),
    // Written before the payload carried the account and project, which the
    // delete action then reads from its inputs.
    'pages-v1': (deployment, url) => ({
      url,
      cloudflareId: `cf-${deployment.id}`
    }),
    'workers-production': (deployment, url) => ({
      url,
      cloudflare: {...workersCloudflare(deployment), environment: 'production'}
    }),
    'workers-preview': (deployment, url) => ({
      url,
      cloudflare: {
        ...workersCloudflare(deployment),
        environment: 'preview',
        previewId: previewIdOf(previewOf(deployment))
      }
    }),
    // What GitHub Pages' `actions/deploy-pages` records.
    'foreign-empty': () => ({}),
    'foreign-other': (_deployment, url) => ({
      url,
      vercel: {deploymentId: 'dpl_1'}
    }),
    // A JSON null, as GitHub stores a payload sent as `null`.
    'foreign-null': () => JSON.parse('null'),
    'foreign-text': () => 'deployed by script',
    'foreign-blank': () => '',
    'near-pages': (deployment, url) => {
      const {projectName: _dropped, ...cloudflare} = pagesCloudflare(deployment)
      return {url, cloudflare}
    },
    'near-v1': (_deployment, url) => ({url, cloudflareId: 42}),
    'near-workers': (deployment, url) => ({
      url,
      cloudflare: {...workersCloudflare(deployment), environment: 'staging'}
    }),
    // The action's shape with one id or name empty, which no deploy writes
    // and no Cloudflare URL can name. Which field is empty varies by id.
    'empty-pages': (deployment, url) => ({
      url,
      cloudflare: {
        ...pagesCloudflare(deployment),
        [emptyField(deployment, ['id', 'accountId', 'projectName'])]: ''
      }
    }),
    'empty-v1': (_deployment, url) => ({url, cloudflareId: ''}),
    // A production shape in a production environment, else a preview one.
    'empty-workers': (deployment, url) => ({
      url,
      cloudflare:
        deployment.environment.toLowerCase() === 'production'
          ? {
              ...workersCloudflare(deployment),
              environment: 'production',
              [emptyField(deployment, ['id', 'accountId', 'workerName'])]: ''
            }
          : {
              ...workersCloudflare(deployment),
              environment: 'preview',
              previewId: previewIdOf(previewOf(deployment)),
              [emptyField(deployment, [
                'id',
                'accountId',
                'workerName',
                'previewId'
              ])]: ''
            }
    })
  }

/** The PR comment a deployment of the action's records, if any. */
const commentIdOf = (deployment: Deployment): string | undefined =>
  deployment.comment === true && PRODUCTS[deployment.kind] !== undefined
    ? `C${deployment.id}`
    : undefined

const payloadObject = (deployment: Deployment): unknown => {
  const body = PAYLOADS[deployment.kind](deployment, urlOf(deployment))
  const commentId = commentIdOf(deployment)
  return commentId === undefined ? body : {...(body as object), commentId}
}

const json = (body: unknown, status = 200, headers = {}) =>
  Response.json(body, {status, headers})

const EVENT_PATH =
  '__generated__/payloads/api.github.com/workflow_dispatch/payload.json'

const INPUTS = {
  cloudflareApiToken: 'INPUT_CLOUDFLARE-API-TOKEN',
  githubToken: 'INPUT_GITHUB-TOKEN',
  keepLatest: 'INPUT_KEEP-LATEST',
  product: 'INPUT_CLOUDFLARE-PRODUCT',
  environment: 'INPUT_GITHUB-ENVIRONMENT',
  accountId: 'INPUT_CLOUDFLARE-ACCOUNT-ID',
  projectName: 'INPUT_CLOUDFLARE-PROJECT-NAME'
}

/** The deployments' GitHub and Cloudflare state, across the runs of one history. */
type World = {
  states: {before: Array<Deployment>; after: Array<Deployment>}
  githubDeleted: Set<string>
  cloudflareDeleted: Set<string>
  /** Page 2 onwards is served from `after`, in the first run only. */
  shifted: boolean
  /** Refused deletions, in the first run only. */
  refused: ReadonlyMap<string, Refusal>
  /** The Workers Previews as Cloudflare holds them. */
  previews: Map<PreviewName, PreviewHolding>
  history: History
}

/**
 * One summary file for the worker: `@actions/core` keeps the first path it
 * sees, so every run writes here. Emptied before each run, as the runner
 * creates it empty before each step.
 */
const SUMMARY_PATH = path.join(
  mkdtempSync(path.join(tmpdir(), 'delete-oracle-')),
  'summary.md'
)

/** The Cloudflare paths the stand-in accepts, for this history's account. */
const PAGES_PATH =
  /^\/client\/v4\/accounts\/account\/pages\/projects\/project\/deployments\/([^/?]+)$/
const PREVIEW_PATH =
  /^\/client\/v4\/accounts\/account\/workers\/workers\/worker\/previews\/preview-([ab])(\/deployments(?:\/([^/?]+))?)?$/

/** The JSON `null` GitHub and Cloudflare send, which the code must read. */
const WIRE_NULL = JSON.parse('null') as null

/** Cloudflare's answer to a request it refuses, with `code`. */
const cloudflareError = (status: number, code: number, message: string) =>
  json({success: false, errors: [{code, message}], messages: []}, status)

/** The event a run is triggered by, and the file GitHub writes for it. */
type TriggeredBy = {GITHUB_EVENT_NAME: string; GITHUB_EVENT_PATH: string}

const runEnvironment = (history: History) => ({
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_EVENT_PATH: EVENT_PATH,
  GITHUB_HEAD_REF: '',
  GITHUB_REF_NAME: 'main',
  GITHUB_SHA: 'ffac537e6cbbf934b08745a378932722df287a53',
  GITHUB_REPOSITORY: 'owner/repo',
  GITHUB_API_URL: 'https://api.github.com',
  GITHUB_GRAPHQL_URL: 'https://api.github.com/graphql',
  GITHUB_STEP_SUMMARY: SUMMARY_PATH,
  [INPUTS.cloudflareApiToken]: 'cloudflare-token',
  [INPUTS.githubToken]: 'github-token',
  [INPUTS.accountId]: 'account',
  [INPUTS.projectName]: 'project',
  [INPUTS.keepLatest]: String(history.keepLatest),
  [INPUTS.product]: history.product === 'both' ? '' : history.product,
  [INPUTS.environment]:
    history.environmentInput === 'none' ? '' : history.environmentInput
})

/** The stand-in GitHub and Cloudflare for one run. A throw is a failed request. */
const standIn = (
  world: World,
  record: {
    github: Array<string>
    cloudflare: Array<string>
    previewsDeleted: Array<string>
    /** Each Cloudflare deployment gone in this run, a whole Preview's included. */
    destroyed: Array<string>
  }
) => {
  // Deleted deployments drop out of what GitHub lists.
  const live = {
    before: world.states.before.filter(({id}) => !world.githubDeleted.has(id)),
    after: world.states.after.filter(({id}) => !world.githubDeleted.has(id))
  }
  const states = world.shifted ? live : {before: live.after, after: live.after}
  const listing = (url: URL) => {
    if (
      url.searchParams.get('ref') !== 'main' ||
      url.searchParams.get('per_page') !== String(PER_PAGE)
    ) {
      throw new Error(`unexpected listing ${url.search}`)
    }
    const page = Number(url.searchParams.get('page') ?? '1')
    const filter = (url.searchParams.get('environment') ??
      'none') as History['environmentInput']
    const served = githubPage(filter, page, states)
    const next = new URL(url)
    next.searchParams.set('page', String(page + 1))
    return json(
      served.items.map(deployment => ({
        node_id: deployment.id,
        environment: deployment.environment,
        payload: payload(deployment)
      })),
      200,
      served.more ? {link: `<${next.href}>; rel="next"`} : {}
    )
  }
  const graphql = (init?: RequestInit) => {
    const body = JSON.parse(
      typeof init?.body === 'string' ? init.body : '{}'
    ) as {
      query?: string
      variables?: {
        deployment?: {id?: string}
        status?: {deploymentId?: string; state?: string}
        comment?: {id?: string}
      }
    }
    const id = body.variables?.deployment?.id
    const deployment = world.states.after.find(held => held.id === id)
    const commentId = deployment && commentIdOf(deployment)
    if (
      deployment === undefined ||
      !body.query?.includes('createDeploymentStatus') ||
      !body.query.includes('deleteDeployment') ||
      body.variables?.status?.deploymentId !== deployment.id ||
      body.variables.status.state !== 'INACTIVE' ||
      body.query.includes('deleteIssueComment') !== (commentId !== undefined) ||
      body.variables.comment?.id !== commentId
    ) {
      throw new Error('unexpected GraphQL request')
    }
    record.github.push(deployment.id)
    if (world.refused.get(deployment.id) === 'github') {
      return json({
        data: {},
        errors: [
          {
            type: 'FORBIDDEN',
            path: ['createDeploymentStatus'],
            message: 'Resource not accessible by integration'
          }
        ]
      })
    }
    if (world.githubDeleted.has(deployment.id)) {
      return json({
        // GitHub also sends each failed field as null; the action reads only `errors`.
        data: {},
        errors: [
          {
            type: 'NOT_FOUND',
            path: ['createDeploymentStatus'],
            message: `Could not resolve to a node with the global id of '${deployment.id}'.`
          }
        ]
      })
    }
    world.githubDeleted.add(deployment.id)
    if (world.refused.get(deployment.id) === 'comment' && commentId) {
      return json({
        data: {
          createDeploymentStatus: {clientMutationId: WIRE_NULL},
          deleteDeployment: {clientMutationId: WIRE_NULL},
          deleteIssueComment: WIRE_NULL
        },
        errors: [
          {
            type: 'NOT_FOUND',
            path: ['deleteIssueComment'],
            message: `Could not resolve to a node with the global id of '${commentId}'.`
          }
        ]
      })
    }
    return json({
      data: {
        createDeploymentStatus: {clientMutationId: WIRE_NULL},
        deleteDeployment: {clientMutationId: WIRE_NULL},
        ...(commentId && {deleteIssueComment: {clientMutationId: WIRE_NULL}})
      }
    })
  }
  const refusedOnCloudflare = (id: string) =>
    // The id is the GitHub deployment's, behind a `cf-` or `wk-` prefix.
    world.refused.get(id.slice('cf-'.length)) === 'cloudflare'
  const pages = (id: string) => {
    record.cloudflare.push(id)
    if (refusedOnCloudflare(id)) {
      return cloudflareError(403, 10_000, 'Authentication error')
    }
    if (world.cloudflareDeleted.has(id)) {
      return cloudflareError(404, 8_000_009, 'not found')
    }
    world.cloudflareDeleted.add(id)
    record.destroyed.push(id)
    // As the live API answers a DELETE: 200, with a null result.
    return json({result: WIRE_NULL, success: true, errors: [], messages: []})
  }
  const previewDeployment = (preview: PreviewHolding, id: string) => {
    record.cloudflare.push(id)
    if (refusedOnCloudflare(id)) {
      return cloudflareError(403, 10_000, 'Authentication error')
    }
    if (preview.deleted) {
      return cloudflareError(404, 10_025, 'Preview not found')
    }
    if (!preview.holdings.includes(id)) {
      return cloudflareError(404, 10_071, 'not found')
    }
    if (preview.holdings[0] === id) {
      return cloudflareError(
        409,
        10_339,
        'Actively deployed versions cannot be deleted'
      )
    }
    preview.holdings = preview.holdings.filter(held => held !== id)
    record.destroyed.push(id)
    return json({result: WIRE_NULL, success: true, errors: [], messages: []})
  }
  const cloudflare = (url: URL, method: string) => {
    const pagesId = PAGES_PATH.exec(url.pathname)?.[1]
    if (
      pagesId !== undefined &&
      method === 'DELETE' &&
      url.searchParams.get('force') === 'true'
    ) {
      return pages(pagesId)
    }
    const [, name, deployments, id] = PREVIEW_PATH.exec(url.pathname) ?? []
    const preview = world.previews.get(name as PreviewName)
    if (preview === undefined) {
      throw new Error(`unexpected Cloudflare ${method} ${url.href}`)
    }
    if (id !== undefined && method === 'DELETE') {
      return previewDeployment(preview, id)
    }
    if (
      deployments !== undefined &&
      method === 'GET' &&
      url.searchParams.get('per_page') === String(PREVIEW_DEPLOYMENT_COUNT_MAX)
    ) {
      // As the live API answers: `errors` and `messages` are null.
      return json({
        success: true,
        errors: WIRE_NULL,
        messages: WIRE_NULL,
        result: preview.holdings
          .slice(0, PREVIEW_DEPLOYMENT_COUNT_MAX)
          .map(held => ({id: held}))
      })
    }
    if (
      deployments === undefined &&
      method === 'DELETE' &&
      url.searchParams.get('force') === 'true' &&
      !preview.deleted
    ) {
      record.previewsDeleted.push(previewIdOf(name as PreviewName))
      record.destroyed.push(...preview.holdings)
      preview.holdings = []
      preview.deleted = true
      return json({result: WIRE_NULL, success: true, errors: [], messages: []})
    }
    throw new Error(`unexpected Cloudflare ${method} ${url.href}`)
  }
  return (input: string | URL | Request, init?: RequestInit): Response => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method =
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    const authorization = new Headers(
      input instanceof Request ? input.headers : init?.headers
    )
      .get('authorization')
      ?.toLowerCase()
    const github = authorization === 'bearer github-token'
    if (url.pathname === '/repos/owner/repo/deployments' && github) {
      return listing(url)
    }
    if (url.href === 'https://api.github.com/graphql' && github) {
      return graphql(init)
    }
    if (
      url.hostname === 'api.cloudflare.com' &&
      authorization === 'bearer cloudflare-token'
    ) {
      return cloudflare(url, method)
    }
    throw new Error(`unexpected ${method} ${url.href}`)
  }
}

const lines = (calls: ReadonlyArray<ReadonlyArray<unknown>>) =>
  calls.map(([message]) => String(message))

/** The message the step fails with, as `reportFailure` reports it. */
const failureMessage = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

/**
 * The job summary's rows, as `[id, ✅ or ❌, environment, url]`, sorted,
 * whether each failed row says why, and which succeeded rows give a reason.
 */
const summaryRows = (html: string) => {
  const rows = [...html.matchAll(/<tr>(.*?)<\/tr>/gs)]
    .map(([, row]) =>
      // `@actions/core` writes an empty cell as a bare `<td>`, with no `</td>`.
      row!
        .split('<td>')
        .slice(1)
        .map(cell => cell.replace(/<\/td>$/, ''))
    )
    .filter(cells => cells.length === SUMMARY_COLUMN_COUNT)
  return {
    rows: rows
      .map(([id, success, environment, url]) => [
        id!,
        success!,
        environment!,
        /href='([^']*)'/.exec(url!)?.[1] ?? ''
      ])
      .toSorted((left, right) => left[0]!.localeCompare(right[0]!)),
    failedUnexplained: rows.filter(
      cells => cells[1] === '❌' && cells[SUMMARY_COLUMN_COUNT - 1] === ''
    ).length,
    /** The ✅ rows whose Error cell gives a reason, sorted. */
    warned: rows
      .filter(
        cells => cells[1] === '✅' && cells[SUMMARY_COLUMN_COUNT - 1] !== ''
      )
      .map(([id]) => id!)
      .toSorted()
  }
}

/** Id, Success, Environment, Environment Url, Comment Id, Error. */
const SUMMARY_COLUMN_COUNT = 6

/** One run of the action. Returns its requests, log lines, summary and result. */
/**
 * One run of the action. `keepLatestBypass` replaces keep-latest after the
 * input schema has read it, as a schema that stopped checking would.
 * `triggeredBy` replaces the dispatch of `main` that runs it.
 */
const runOnce = async (
  history: History,
  world: World,
  keepLatestBypass?: number,
  triggeredBy?: TriggeredBy
) => {
  writeFileSync(SUMMARY_PATH, '')
  const environment = {...runEnvironment(history), ...triggeredBy}
  const saved = Object.fromEntries(
    Object.keys(environment).map(key => [key, process.env[key]])
  )
  Object.assign(process.env, environment)
  const record = {
    github: [] as Array<string>,
    cloudflare: [] as Array<string>,
    previewsDeleted: [] as Array<string>,
    destroyed: [] as Array<string>
  }
  const respond = standIn(world, record)
  // Deletion requests in flight: each answer waits a macrotask, so the
  // requests a run sends together overlap. The listing comes first, alone.
  const flight = {now: 0, max: 0}
  // A throw in `respond` rejects, as a failed fetch does.
  const fetchStub = (input: string | URL | Request, init?: RequestInit) => {
    const deleting =
      new URL(input instanceof Request ? input.url : input).pathname !==
      '/repos/owner/repo/deployments'
    if (deleting) {
      flight.now++
      flight.max = Math.max(flight.max, flight.now)
    }
    return new Promise<void>(resolve => {
      setImmediate(resolve)
    })
      .then(() => respond(input, init))
      .finally(() => {
        if (deleting) {
          flight.now--
        }
      })
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = fetchStub
  vi.mocked(core.info).mockClear()
  vi.mocked(core.warning).mockClear()
  try {
    // Production throwing while it loads (a decoder built at module scope)
    // is a step that fails, which the step law judges, not a setup failure.
    const main = await import('@/delete/main.js').catch(
      (error: unknown) =>
        new Error(`failed to load: ${String(error)}`, {cause: error})
    )
    if (main instanceof Error) {
      return {
        ...record,
        inFlightMax: flight.max,
        step: main.message,
        summary: '',
        warnings: [],
        info: []
      }
    }
    const {DeleteInputs} = await import('@/delete/inputs.js')
    const bypass =
      keepLatestBypass === undefined
        ? Layer.empty
        : Layer.effect(
            DeleteInputs,
            Effect.gen(function* () {
              const inputs = yield* DeleteInputs
              return DeleteInputs.of({...inputs, keepLatest: keepLatestBypass})
            })
          )
    // A `run` that throws before it is an Effect is a failed step too.
    const exit = await Promise.resolve()
      .then(() =>
        Effect.runPromiseExit(
          main.run.pipe(
            Effect.provide(bypass),
            Effect.provide(main.DeleteLayer)
          )
        )
      )
      .catch((error: unknown) => Exit.die(error))
    return {
      ...record,
      inFlightMax: flight.max,
      step: Exit.isSuccess(exit) ? 'passed' : failureMessage(exit.cause),
      summary: readFileSync(SUMMARY_PATH, 'utf8'),
      warnings: lines(vi.mocked(core.warning).mock.calls),
      info: lines(vi.mocked(core.info).mock.calls)
    }
  } finally {
    globalThis.fetch = realFetch
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

/** GitHub and Cloudflare before a history's first run. */
const worldAtStart = (
  history: History,
  refused: World['refused'] = new Map()
): World => {
  const states = githubStates(history)
  return {
    states,
    githubDeleted: new Set(),
    cloudflareDeleted: new Set(),
    shifted: true,
    refused,
    previews: previewsAtStart(history, states),
    history
  }
}

const driver = async (
  history: History,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const world = worldAtStart(history, refusedIn(history, githubStates(history)))
  const runs = [await runOnce(history, world)]
  world.shifted = false
  world.refused = new Map<string, Refusal>()
  // At least one re-run: a deploy that landed during the first run's listing
  // is only seen by the next one.
  for (
    let rerun = 0;
    rerun < RERUN_COUNT_MAX && (rerun === 0 || runs.at(-1)!.github.length > 0);
    rerun++
  ) {
    runs.push(await runOnce(history, world))
  }
  observe(
    'github deletions',
    runs.map(run => sorted(run.github))
  )
  observe(
    'cloudflare deletions',
    runs.map(run => sorted(run.cloudflare))
  )
  observe(
    'cap warning',
    runs.map(run =>
      run.warnings.filter(line => line.includes('Deleting the oldest'))
    )
  )
  observe(
    'skip log',
    runs.map(run =>
      run.info.filter(line => line.startsWith('delete - Skipping'))
    )
  )
  observe(
    'malformed warning',
    runs.map(run =>
      run.warnings.filter(line => line.startsWith('delete - Skipping'))
    )
  )
  observe(
    'cloudflare destroyed',
    runs.map(run => sorted(run.destroyed))
  )
  observe(
    'previews deleted',
    runs.map(run => sorted(run.previewsDeleted))
  )
  observe(
    'preview deleted log',
    runs.map(run =>
      sorted(
        run.info.filter(line =>
          line.startsWith('Cloudflare Workers Preview deleted')
        )
      )
    )
  )
  observe(
    'preview kept',
    runs.map(run =>
      sorted(
        // Only the kept warning: a Preview this run already deleted answers
        // a later run's deletion with "no longer exists".
        run.warnings.filter(
          line =>
            line.startsWith('Cloudflare Workers Preview ') &&
            line.includes(' kept: ')
        )
      )
    )
  )
  observe(
    'keep log',
    runs.map(run =>
      run.info.filter(line => line.startsWith('delete - Keeping latest'))
    )
  )
  observe(
    'step',
    runs.map(run => run.step)
  )
  observe(
    'summary rows',
    runs.map(run => summaryRows(run.summary))
  )
  observe(
    'says nothing due',
    runs.map(run => ({
      summary: run.summary.includes('No deployments to delete'),
      log: run.info.includes('delete - No deployments to delete')
    }))
  )
  observe(
    'deletions in flight',
    runs.map(run => run.inFlightMax)
  )
  observe(
    'remaining after re-runs',
    sorted(
      world.states.after
        .filter(({id}) => !world.githubDeleted.has(id))
        .map(({id}) => id)
    )
  )
}

// --- Checks ------------------------------------------------------------------

const value = (
  trace: ReadonlyArray<{checkpoint: string; value: unknown}>,
  checkpoint: string
) => trace.find(observation => observation.checkpoint === checkpoint)?.value

/** The trace with the whole value at `checkpoint` changed. */
const corruptValue = (
  trace: ReadonlyArray<{checkpoint: string; value: unknown}>,
  checkpoint: string,
  change: (value: never) => unknown
) =>
  trace.map(observation =>
    observation.checkpoint === checkpoint
      ? {...observation, value: change(observation.value as never)}
      : observation
  )

/** The trace with one run's value at `checkpoint` changed. */
const corruptRun = (
  trace: ReadonlyArray<{checkpoint: string; value: unknown}>,
  checkpoint: string,
  index: number,
  change: (value: never) => unknown
) =>
  trace.map(observation =>
    observation.checkpoint === checkpoint
      ? {
          ...observation,
          value: (observation.value as Array<never>).map((run, at) =>
            at === index ? change(run) : run
          )
        }
      : observation
  )

const LAW_WINDOW = 'the kept window'
const LAW_REST = 'the rest are deleted, oldest first, once each'
const LAW_STEP = 'the step passes when every deletion succeeds'
const LAW_CONVERGES = 're-running converges'
const LAW_SKIP_LOG = "it says how many of another tool's deployments it skipped"
const LAW_KEEP_LOG = 'it says what it keeps'
const LAW_PREVIEW =
  'a Workers Preview goes whole only when nothing in it must stay'
const LAW_FAILED =
  'a refused deletion fails the step, after the summary lists every row'
const LAW_PARTIAL =
  "a PR comment that can't be deleted leaves the row a success, with the reason"
const LAW_PREVIEW_LOG = 'it says which Workers Previews it deleted whole'

const pagesProduction = {
  kind: 'pages',
  environment: 'production',
  asJson: false
} as const

const histories = {
  arbitrary,
  // A history past the cap makes 500 requests a run, so each run costs; the
  // constructed histories enter every state a law needs.
  runs: 30,
  fixedSeeds: [20_261_218],
  bases: 2,
  states: [
    'another tool in the window',
    'a non-empty foreign payload in the window',
    'a near miss in the window',
    'two environments, one product',
    'listed twice and due',
    'listed twice inside a window',
    'another tool listed twice',
    'over the cap',
    'one over the cap',
    'at the cap',
    'nothing due',
    'one product selected',
    'environment input set',
    'a re-run deletes more',
    'a deletion refused on Cloudflare',
    'a deletion refused on GitHub',
    'one environment listed in two cases',
    'ten malformed payloads listed',
    'more than ten malformed payloads listed',
    'a Preview deleted whole',
    'a Preview deleted with deployments GitHub has no record of',
    'a Preview at its 100-deployment limit deleted whole',
    "a Preview deleted with another branch's deployments",
    'a Preview kept, keep-latest above 0',
    'a Preview deleted whole, keep-latest above 0',
    'a Preview at its 100-deployment limit deleted whole, keep-latest above 0',
    "a Preview kept for this branch's deployment",
    'a Preview kept at keep-latest 0, github-environment set',
    'a malformed payload listed twice',
    'an empty id in a Workers production payload',
    'a PR comment deletion refused'
  ],
  constructed: [
    {
      name: 'a GitHub Pages deploy is the newest on main',
      enters: ['another tool in the window'],
      build: (base: History): History => ({
        ...base,
        recent: [
          {kind: 'foreign-empty', environment: 'production', asJson: false},
          pagesProduction,
          pagesProduction
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 1,
        product: 'both',
        environmentInput: 'none'
      })
    },
    {
      name: "other tools' payloads are the newest on main",
      enters: [
        'a non-empty foreign payload in the window',
        'a near miss in the window'
      ],
      build: (base: History): History => ({
        ...base,
        recent: [
          {kind: 'foreign-other', environment: 'production', asJson: false},
          {kind: 'near-pages', environment: 'production', asJson: true},
          {kind: 'foreign-null', environment: 'production', asJson: false},
          {kind: 'foreign-text', environment: 'production', asJson: true},
          {kind: 'foreign-blank', environment: 'production', asJson: false},
          {kind: 'near-v1', environment: 'production', asJson: false},
          {kind: 'near-workers', environment: 'preview', asJson: false},
          pagesProduction,
          {kind: 'workers-preview', environment: 'preview', asJson: false},
          pagesProduction
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 1,
        product: 'both',
        environmentInput: 'none'
      })
    },
    {
      name: "a fork pull request's preview is the newest on main",
      enters: ['two environments, one product'],
      build: (base: History): History => ({
        ...base,
        recent: [
          {kind: 'pages', environment: 'preview', asJson: false},
          pagesProduction,
          pagesProduction
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 1,
        product: 'both',
        environmentInput: 'none'
      })
    },
    {
      name: 'a deploy lands while page 1 is read',
      enters: ['listed twice and due', 'a re-run deletes more'],
      build: (base: History): History => ({
        ...base,
        recent: [],
        older: {count: 120, pattern: [pagesProduction]},
        landsBeforePage2: [pagesProduction],
        keepLatest: 2,
        product: 'both',
        environmentInput: 'none'
      })
    },
    {
      name: 'a deploy lands inside a window that spans two pages',
      enters: ['listed twice inside a window'],
      build: (base: History): History => ({
        ...base,
        recent: [],
        older: {count: 101, pattern: [pagesProduction]},
        landsBeforePage2: [pagesProduction],
        keepLatest: 101,
        product: 'both',
        environmentInput: 'none'
      })
    },
    {
      name: 'more than 500 due',
      enters: ['over the cap', 'a re-run deletes more'],
      build: (base: History): History => ({
        ...base,
        older: {
          count: 600,
          pattern: [
            pagesProduction,
            {
              kind: 'workers-production',
              environment: 'production',
              asJson: false
            }
          ]
        },
        keepLatest: 2,
        product: 'both',
        environmentInput: 'none'
      })
    },
    {
      name: 'one more than 500 due',
      enters: ['one over the cap'],
      build: (base: History): History => ({
        ...base,
        recent: [],
        older: {count: 501, pattern: [pagesProduction]},
        landsBeforePage2: [],
        keepLatest: 0,
        product: 'both',
        environmentInput: 'none'
      })
    },
    {
      name: 'exactly 500 due',
      enters: ['at the cap'],
      build: (base: History): History => ({
        ...base,
        recent: [],
        older: {count: 500, pattern: [pagesProduction]},
        landsBeforePage2: [],
        keepLatest: 0,
        product: 'both',
        environmentInput: 'none'
      })
    },
    {
      name: 'a deletion is refused',
      enters: [
        'a deletion refused on Cloudflare',
        'a deletion refused on GitHub'
      ],
      build: (base: History): History => ({
        ...base,
        recent: [
          pagesProduction,
          pagesProduction,
          pagesProduction,
          {kind: 'workers-preview', environment: 'preview', asJson: false},
          {kind: 'workers-preview', environment: 'preview', asJson: false},
          {
            kind: 'workers-production',
            environment: 'production',
            asJson: false
          },
          {kind: 'workers-production', environment: 'production', asJson: false}
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 1,
        product: 'both',
        environmentInput: 'none',
        // R1, a Pages deployment due, on Cloudflare; R6, a Workers production
        // deployment due, on GitHub.
        refusals: [
          {position: 1, at: 'cloudflare'},
          {position: 6, at: 'github'}
        ]
      })
    },
    {
      name: 'Production and production on one branch',
      enters: ['one environment listed in two cases'],
      build: (base: History): History => ({
        ...base,
        recent: [
          {kind: 'pages', environment: 'Production', asJson: false},
          {kind: 'pages', environment: 'production', asJson: false}
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 1,
        environmentInput: 'none',
        product: 'both'
      })
    },
    {
      name: 'keep-latest keeps the newest preview in another Preview',
      enters: ['a Preview deleted whole, keep-latest above 0'],
      build: (base: History): History => ({
        ...base,
        recent: [
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'b'
          },
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'a'
          }
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 1,
        product: 'both',
        environmentInput: 'none',
        refusals: [],
        previews: {
          a: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          },
          b: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          }
        }
      })
    },
    {
      name: 'ten malformed payloads',
      enters: ['ten malformed payloads listed'],
      build: (base: History): History => ({
        ...base,
        recent: [],
        older: {
          count: 10,
          pattern: [
            {kind: 'near-pages', environment: 'production', asJson: false}
          ]
        },
        landsBeforePage2: [],
        environmentInput: 'none'
      })
    },
    {
      name: 'eleven malformed payloads',
      enters: ['more than ten malformed payloads listed'],
      build: (base: History): History => ({
        ...base,
        recent: [],
        older: {
          count: 11,
          pattern: [
            {kind: 'near-pages', environment: 'production', asJson: false}
          ]
        },
        landsBeforePage2: [],
        environmentInput: 'none'
      })
    },
    {
      name: "a branch's Preview holds deployments GitHub has no record of",
      enters: [
        'a Preview deleted whole',
        'a Preview deleted with deployments GitHub has no record of'
      ],
      build: (base: History): History => ({
        ...base,
        recent: [
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'a'
          },
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'a'
          }
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 0,
        product: 'both',
        environmentInput: 'none',
        refusals: [],
        previews: {
          a: {
            untracked: 2,
            elsewhere: 0,
            deletedBranch: 1,
            elsewhereNewer: false
          },
          b: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          }
        }
      })
    },
    {
      name: 'a Preview at its 100-deployment limit',
      enters: ['a Preview at its 100-deployment limit deleted whole'],
      build: (base: History): History => ({
        ...base,
        recent: [
          // One of this branch's, so the Cloudflare listing its latest deletion
          // triggers is exactly the 100 the Preview holds.
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'a'
          }
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 0,
        product: 'both',
        environmentInput: 'none',
        refusals: [],
        previews: {
          a: {
            untracked: 99,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          },
          b: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          }
        }
      })
    },
    {
      name: 'another branch deploys to the Preview',
      enters: ["a Preview deleted with another branch's deployments"],
      build: (base: History): History => ({
        ...base,
        recent: [
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'a'
          },
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'a'
          }
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 0,
        product: 'both',
        environmentInput: 'none',
        refusals: [],
        previews: {
          a: {
            untracked: 1,
            elsewhere: 1,
            deletedBranch: 0,
            elsewhereNewer: false
          },
          b: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          }
        }
      })
    },
    {
      name: 'keep-latest keeps a deployment beside the Preview',
      enters: ['a Preview kept, keep-latest above 0'],
      build: (base: History): History => ({
        ...base,
        recent: [
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'a'
          },
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'b'
          },
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'b'
          }
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 1,
        product: 'both',
        environmentInput: 'none',
        refusals: [],
        previews: {
          a: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          },
          b: {
            untracked: 1,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          }
        }
      })
    },
    {
      name: 'keep-latest covers everything',
      enters: ['nothing due'],
      build: (base: History): History => ({
        ...base,
        recent: [pagesProduction],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 1,
        environmentInput: 'none'
      })
    },
    {
      name: 'only Workers selected beside Pages',
      enters: ['one product selected'],
      build: (base: History): History => ({
        ...base,
        recent: [
          pagesProduction,
          {kind: 'workers-preview', environment: 'preview', asJson: false},
          pagesProduction,
          {kind: 'workers-preview', environment: 'preview', asJson: false}
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 0,
        product: 'workers',
        environmentInput: 'none'
      })
    },
    {
      name: 'github-environment narrows the listing',
      enters: ['environment input set'],
      build: (base: History): History => ({
        ...base,
        recent: [
          {kind: 'pages', environment: 'preview', asJson: false},
          pagesProduction,
          pagesProduction
        ],
        keepLatest: 0,
        environmentInput: 'production'
      })
    },
    {
      name: "a deploy lands while another tool's deployments are paged",
      enters: ['another tool listed twice'],
      build: (base: History): History => ({
        ...base,
        recent: [],
        older: {
          count: 120,
          pattern: [
            {kind: 'foreign-empty', environment: 'production', asJson: false}
          ]
        },
        landsBeforePage2: [pagesProduction],
        keepLatest: 0,
        environmentInput: 'none'
      })
    },
    {
      name: 'a deploy lands while malformed payloads are paged',
      enters: ['a malformed payload listed twice'],
      build: (base: History): History => ({
        ...base,
        recent: [],
        older: {
          count: 120,
          pattern: [
            {kind: 'near-pages', environment: 'production', asJson: false}
          ]
        },
        landsBeforePage2: [pagesProduction],
        keepLatest: 0,
        environmentInput: 'none'
      })
    },
    {
      name: 'an empty id in every payload shape',
      enters: ['an empty id in a Workers production payload'],
      build: (base: History): History => ({
        ...base,
        recent: [
          {kind: 'empty-pages', environment: 'production', asJson: false},
          {kind: 'empty-v1', environment: 'production', asJson: true},
          // R2, R3 and R4: the field emptied follows the id, so each of the
          // three a production payload names is empty in one.
          {kind: 'empty-workers', environment: 'production', asJson: false},
          {kind: 'empty-workers', environment: 'production', asJson: true},
          {kind: 'empty-workers', environment: 'Production', asJson: false},
          {kind: 'empty-workers', environment: 'preview', asJson: true},
          pagesProduction
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 0,
        product: 'both',
        environmentInput: 'none'
      })
    },
    {
      name: "a window's deployment shares a Preview with one due",
      enters: ["a Preview kept for this branch's deployment"],
      build: (base: History): History => ({
        ...base,
        // R1 is due and Preview a's latest; R2, in Preview a too, is the
        // newest of staging, so keep-latest 1 keeps it.
        recent: [
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'b'
          },
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'a'
          },
          {
            kind: 'workers-preview',
            environment: 'staging',
            asJson: false,
            preview: 'a'
          }
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 1,
        product: 'both',
        environmentInput: 'none',
        refusals: [],
        previews: {
          a: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          },
          b: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          }
        }
      })
    },
    {
      name: 'github-environment set at keep-latest 0',
      enters: ['a Preview kept at keep-latest 0, github-environment set'],
      build: (base: History): History => ({
        ...base,
        // R0 is listed and due; R1, in staging, is not listed.
        recent: [
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'a'
          },
          {
            kind: 'workers-preview',
            environment: 'staging',
            asJson: false,
            preview: 'a'
          }
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 0,
        product: 'both',
        environmentInput: 'preview',
        refusals: [],
        previews: {
          a: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          },
          b: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          }
        }
      })
    },
    {
      name: 'a full Preview of due deployments at keep-latest 1',
      enters: [
        'a Preview at its 100-deployment limit deleted whole, keep-latest above 0'
      ],
      build: (base: History): History => ({
        ...base,
        // Four Pages deletions go first, so Preview a's latest is listed
        // while its other 99 deployments are all still in it.
        recent: [
          pagesProduction,
          pagesProduction,
          pagesProduction,
          pagesProduction,
          pagesProduction,
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: false,
            preview: 'b'
          }
        ],
        older: {
          count: 100,
          pattern: [
            {
              kind: 'workers-preview',
              environment: 'preview',
              asJson: false,
              preview: 'a'
            }
          ]
        },
        landsBeforePage2: [],
        keepLatest: 1,
        product: 'both',
        environmentInput: 'none',
        refusals: [],
        previews: {
          a: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          },
          b: {
            untracked: 0,
            elsewhere: 0,
            deletedBranch: 0,
            elsewhereNewer: false
          }
        }
      })
    },
    {
      name: "a deployment's PR comment can't be deleted",
      enters: ['a PR comment deletion refused'],
      build: (base: History): History => ({
        ...base,
        recent: [
          {...pagesProduction, comment: true},
          {...pagesProduction, comment: true},
          {
            kind: 'workers-preview',
            environment: 'preview',
            asJson: true,
            comment: true
          }
        ],
        older: {count: 0, pattern: base.older.pattern},
        landsBeforePage2: [],
        keepLatest: 0,
        product: 'both',
        environmentInput: 'none',
        // R1 on its comment only; R2, a Workers preview, too.
        refusals: [
          {position: 1, at: 'comment'},
          {position: 2, at: 'comment'}
        ]
      })
    }
  ]
}

const reached = (_history: History, _trace: unknown, expected: Expected) =>
  expected.reach

oracleProperty({
  id: 'delete-selection/kept-window',
  law: {
    statement:
      "For every listing and every keep-latest N, every run of the delete action never deletes, on GitHub or on Cloudflare, one of the N newest distinct deployments of its product and GitHub Environment, a deployment of a product cloudflare-product leaves out, or a deployment whose payload it didn't write.",
    authority:
      'delete/README.md, Inputs: keep-latest is the "Number of the newest deployments of each Cloudflare product (Pages, Workers) to keep"; cloudflare-product limits deletion to that product; "This action can only delete deployments … created by" the deploy action. Decision by Andy Kenward (GitHub andykenward), 2026-12-18: count per product and GitHub Environment, and skip deployments another tool made; environment names compare case-insensitively.',
    limits:
      "Newest is GitHub's listing order, served newest first; the oracle does not try other orders. Environment names come in two cases (Production, PREVIEW); github-environment is always lower case, and GitHub's own case handling of that filter is not modelled. Listings hold at most 632 deployments, and keep-latest past 130 keeps all of them."
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) => {
    const deleted = value(trace, 'github deletions') as Array<Array<string>>
    const deletedKept = deleted.map((ids, index) => {
      const kept = new Set(expected.runs[index]?.protected)
      return ids.filter(id => kept.has(id))
    })
    const destroyed = value(trace, 'cloudflare destroyed') as Array<
      Array<string>
    >
    const destroyedKept = destroyed.map((ids, index) => {
      const kept = new Set(expected.runs[index]?.protectedCloudflare)
      return ids.filter(id => kept.has(id))
    })
    return (
      differs(
        'github deletions',
        LAW_WINDOW,
        deletedKept,
        deleted.map(() => []),
        'deleted a deployment it must keep'
      ) ??
      differs(
        'cloudflare destroyed',
        LAW_WINDOW,
        destroyedKept,
        destroyed.map(() => []),
        'deleted on Cloudflare a deployment it must keep'
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'deletes the newest Pages deployment',
      law: LAW_WINDOW,
      history: {constructed: 'a GitHub Pages deploy is the newest on main'},
      corrupt: trace =>
        corruptRun(trace, 'github deletions', 0, (ids: Array<string>) =>
          sorted([...ids, 'R1'])
        )
    },
    {
      name: "deletes a window's deployment with its Preview",
      law: LAW_WINDOW,
      history: {
        constructed: "a window's deployment shares a Preview with one due"
      },
      corrupt: trace =>
        corruptRun(trace, 'cloudflare destroyed', 0, (ids: Array<string>) =>
          sorted([...ids, 'wk-R2'])
        )
    }
  ]
})

oracleProperty({
  id: 'delete-selection/rest-deleted',
  law: {
    statement:
      'For every listing, each run deletes every other deployment the deploy actions made, of a selected product, exactly once: on GitHub, and on Cloudflare unless it is a Workers production version. With more than 500 due, the run deletes the oldest 500 and warns with the number due.',
    authority:
      'delete/README.md: "A run deletes at most 500 deployments, oldest first … With more, it warns"; "What it deletes" table (Workers production: nothing on Cloudflare). Decision by Andy Kenward (GitHub andykenward), 2026-12-18: a deployment listed twice is deleted once.',
    limits:
      "A refused deletion is refused in the first run only, so a re-run deletes it; how batchDelete recovers inside a row is its own behavior. A Workers Preview deleted whole is deleteWorkersDeployment behavior. The stand-in's answers to a repeated deletion (GitHub's NOT_FOUND on createDeploymentStatus, Cloudflare's 404 with 8000009 or 10071) and its shifted pages are the shapes the APIs document, not recorded responses."
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'github deletions',
      LAW_REST,
      value(trace, 'github deletions'),
      expected.runs.map(run => run.githubDeleted)
    ) ??
    differs(
      'cloudflare deletions',
      LAW_REST,
      value(trace, 'cloudflare deletions'),
      expected.runs.map(run => run.cloudflareDeleted)
    ) ??
    differs(
      'cap warning',
      LAW_REST,
      value(trace, 'cap warning'),
      expected.runs.map(run => run.capWarning)
    ) ??
    pass,
  calibrations: [
    {
      name: 'deletes one of the newest due instead of the oldest',
      law: LAW_REST,
      history: {constructed: 'more than 500 due'},
      corrupt: trace =>
        corruptRun(trace, 'github deletions', 0, (ids: Array<string>) =>
          sorted([...ids.slice(1), 'O0'])
        )
    }
  ]
})

oracleProperty({
  id: 'delete-selection/step-passes',
  law: {
    statement:
      'For every listing in which each Cloudflare and GitHub request succeeds, every run passes, including when another tool\'s deployments are listed; when no deployment is due, the job summary and the log say "No deployments to delete".',
    authority:
      'delete/README.md, What it deletes (flowchart: "Any row failed?" → "Step passes"). __tests__/delete/main.test.ts: "No deployments to delete" in the job summary and the log. Decision by Andy Kenward (GitHub andykenward), 2026-12-18: skip deployments another tool made.',
    limits:
      'Runs with a refused deletion are judged by the failed-deletion law. A refused PR comment deletion fails no row, so those runs pass too (the partial-failure law).'
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'step',
      LAW_STEP,
      (value(trace, 'step') as Array<string>).filter(
        (_step, index) => expected.runs[index]?.step === 'passed'
      ),
      expected.runs.filter(run => run.step === 'passed').map(() => 'passed')
    ) ??
    differs(
      'says nothing due',
      LAW_STEP,
      value(trace, 'says nothing due'),
      expected.runs.map(run => ({summary: run.nothingDue, log: run.nothingDue}))
    ) ??
    pass,
  calibrations: [
    {
      name: 'fails a clean run',
      law: LAW_STEP,
      history: {constructed: 'keep-latest covers everything'},
      corrupt: trace => corruptRun(trace, 'step', 0, () => 'failed')
    }
  ]
})

oracleProperty({
  id: 'delete-selection/converges',
  law: {
    statement:
      'For every listing, re-running the action on what is left ends with exactly the keep-latest newest deployments of each selected product in each GitHub Environment, plus every deployment of an unselected product, another tool, a malformed payload, or an environment github-environment leaves out; a run then deletes nothing.',
    authority:
      'delete/README.md: "the next run continues"; Troubleshooting: "Re-run until it stops". Decision by Andy Kenward (GitHub andykenward), 2026-12-18: count per product and GitHub Environment, names compared case-insensitively.',
    limits: `At most ${RERUN_COUNT_MAX} re-runs, enough for the 632 deployments the histories hold at most.`
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'remaining after re-runs',
      LAW_CONVERGES,
      value(trace, 'remaining after re-runs'),
      expected.remaining
    ) ??
    differs(
      'last re-run deletions',
      LAW_CONVERGES,
      (value(trace, 'github deletions') as Array<Array<string>>).at(-1),
      []
    ) ??
    pass,
  calibrations: [
    {
      name: 'leaves one deployment too many',
      law: LAW_CONVERGES,
      history: {constructed: 'more than 500 due'},
      corrupt: trace =>
        corruptValue(trace, 'remaining after re-runs', (left: Array<string>) =>
          sorted([...left, 'O599'])
        )
    }
  ]
})

oracleProperty({
  id: 'delete-selection/skip-log',
  law: {
    statement:
      "For every listing, when a run's listing holds deployments another tool made, it logs 'delete - Skipping <n> deployments the deploy actions didn't make', with n the number of distinct such deployments listed; when it holds deployments whose payload has the deploy actions' shape (a cloudflare or cloudflareId key) but doesn't decode, it warns 'delete - Skipping <m> deployments whose payload looks like the deploy actions' but isn't valid: <ids>', naming the first 10 in listing order; with none of either, no such line.",
    authority:
      "Decision by Andy Kenward (GitHub andykenward), 2026-12-18: keep the log of skipped deployments, so a user sees why a listed deployment wasn't deleted; skip a malformed payload of the action's shape with a warning, naming at most 10, the first 10 in listing order (newest first), then ', …'.",
    limits: 'The line goes to the log, not the job summary.'
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload',
    'src/delete/main.ts#MALFORMED_ID_COUNT_MAX'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'skip log',
      LAW_SKIP_LOG,
      value(trace, 'skip log'),
      expected.runs.map(run => run.skipLog)
    ) ??
    differs(
      'malformed warning',
      LAW_SKIP_LOG,
      value(trace, 'malformed warning'),
      expected.runs.map(run => run.malformedWarning)
    ) ??
    pass,
  calibrations: [
    {
      name: 'counts a twice-listed deployment twice',
      law: LAW_SKIP_LOG,
      history: {
        constructed: "a deploy lands while another tool's deployments are paged"
      },
      corrupt: trace =>
        corruptRun(trace, 'skip log', 0, () => [
          "delete - Skipping 121 deployments the deploy actions didn't make"
        ])
    }
  ]
})

oracleProperty({
  id: 'delete-selection/keep-log',
  law: {
    statement:
      "For every listing, each run that lists anything with keep-latest above 0 logs 'delete - Keeping latest <N> deployments of each Cloudflare product in each GitHub Environment', N being keep-latest; otherwise it logs no such line.",
    authority:
      'Decision by Andy Kenward (GitHub andykenward), 2026-12-18: the "Keeping latest" line is promised, and states the window as the action counts it.',
    limits: 'The line goes to the log, not the job summary.'
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'keep log',
      LAW_KEEP_LOG,
      value(trace, 'keep log'),
      expected.runs.map(run => run.keepLog)
    ) ?? pass,
  calibrations: [
    {
      name: 'states a window one too large',
      law: LAW_KEEP_LOG,
      history: {constructed: 'a GitHub Pages deploy is the newest on main'},
      corrupt: trace =>
        corruptRun(trace, 'keep log', 0, () => [
          'delete - Keeping latest 2 deployments of each Cloudflare product in each GitHub Environment'
        ])
    }
  ]
})

oracleProperty({
  id: 'delete-selection/failed-deletion',
  law: {
    statement:
      "For every listing, a run in which Cloudflare or GitHub refuses a deletion fails the step with 'delete - <failed> of <deleted> deployments failed to delete; see the job summary for details', after the other deletions; and every run that deletes anything writes a job summary row for each deletion: its id, ✅ or ❌, its environment and url, and for a ❌ the error.",
    authority:
      'delete/README.md, What it deletes (flowchart: "Delete it on Cloudflare" → "failed" → "Row fails, the rest carry on"; "Job summary of every row" → "Any row failed?" → "Step fails"). Decision by Andy Kenward (GitHub andykenward), 2026-12-18: a failed deletion fails the step.',
    limits:
      "The stand-in refuses with Cloudflare's 403 (code 10000) and GitHub's FORBIDDEN, in the first run only; transient errors that batchDelete retries are not generated. The error cell is checked to be non-empty, not for its text."
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'step',
      LAW_FAILED,
      (value(trace, 'step') as Array<string>).filter(
        (_step, index) => expected.runs[index]?.step !== 'passed'
      ),
      expected.runs.filter(run => run.step !== 'passed').map(run => run.step)
    ) ??
    differs(
      'summary rows',
      LAW_FAILED,
      (
        value(trace, 'summary rows') as Array<ReturnType<typeof summaryRows>>
      ).map(({rows, failedUnexplained}) => ({rows, failedUnexplained})),
      expected.runs.map(run => ({rows: run.rows, failedUnexplained: 0}))
    ) ??
    pass,
  calibrations: [
    {
      name: 'passes a run with a refused deletion',
      law: LAW_FAILED,
      history: {constructed: 'a deletion is refused'},
      corrupt: trace => corruptRun(trace, 'step', 0, () => 'passed')
    }
  ]
})

oracleProperty({
  id: 'delete-selection/workers-preview',
  law: {
    statement:
      "For every listing, when a run deletes a Workers Preview's latest deployment, which Cloudflare won't delete alone, the run deletes the whole Preview if every other deployment in it is one this run deletes, or always with keep-latest 0 and no github-environment; otherwise it keeps the Preview, warning 'Cloudflare Workers Preview <id> kept: it has deployments this run doesn't delete, so its latest, <id>, stays on Cloudflare'. A Preview holds at most 100 deployments, so a listing of 100 is all of them.",
    authority:
      'delete/README.md, What it deletes (Workers preview row). Cloudflare Workers docs, Previews, Limits: "Deployments per Preview | 100", "the oldest deployment in that Preview is deleted". Decision by Andy Kenward (GitHub andykenward), 2026-12-18: with keep-latest 0 a branch\'s Previews go whole, even one another branch also deploys to, but not when github-environment is set, since the run then leaves the branch\'s other environments alone; a listing of exactly 100 is complete.',
    limits:
      "Cloudflare's refusal of a Preview's latest deployment (409, 10339), its Preview-not-found answer (404, 10025) and the listing's shape are from the live checks recorded in src/common/cloudflare/workers/delete.ts, not the API reference, which documents neither. Other branches' records are workers preview deployments in the same Worker; a Worker deleted outright (10007) is not generated."
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload',
    'src/common/cloudflare/workers/delete.ts#deleteWorkersDeploymentPreview'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'previews deleted',
      LAW_PREVIEW,
      value(trace, 'previews deleted'),
      expected.runs.map(run => run.previewsDeleted)
    ) ??
    differs(
      'preview kept',
      LAW_PREVIEW,
      value(trace, 'preview kept'),
      expected.runs.map(run => run.previewKept)
    ) ??
    pass,
  calibrations: [
    {
      name: 'keeps a Preview whose other deployments GitHub has no record of',
      law: LAW_PREVIEW,
      history: {
        constructed:
          "a branch's Preview holds deployments GitHub has no record of"
      },
      corrupt: trace => corruptRun(trace, 'previews deleted', 0, () => [])
    }
  ]
})

oracleProperty({
  id: 'delete-selection/partial-failure',
  law: {
    statement:
      "For every listing, when a run deletes a deployment on Cloudflare and GitHub but GitHub refuses to delete its PR comment, the deployment's row is a ✅ whose Error cell gives the reason, and the run fails only if another row did.",
    authority:
      '.claude/rules/action-runtime.md, Delete step 2: "a status error fails the row, later errors only warn and put the reason in the row\'s warning (shown in the summary\'s Error column)". Decision by Andy Kenward (GitHub andykenward), 2026-12-18: adopt this law.',
    limits:
      "The stand-in refuses the comment with GitHub's NOT_FOUND, in the first run only; a refused deleteDeployment after a successful status is not generated. The Error cell is checked to be non-empty, not for its text."
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runFailure',
    'src/delete/main.ts#runDeploymentsToDelete',
    'src/delete/main.ts#runLogSelection',
    'src/common/github/deployment/payload.ts#payloadProduct',
    'src/common/github/deployment/payload.ts#isMalformedPayload'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'summary rows',
      LAW_PARTIAL,
      (
        value(trace, 'summary rows') as Array<ReturnType<typeof summaryRows>>
      ).map(({warned}) => warned),
      expected.runs.map(run => run.commentFailed)
    ) ??
    differs(
      'step',
      LAW_PARTIAL,
      (value(trace, 'step') as Array<string>).filter(
        (_step, index) => expected.runs[index]?.commentFailed.length !== 0
      ),
      expected.runs
        .filter(run => run.commentFailed.length > 0)
        .map(run => run.step)
    ) ??
    pass,
  calibrations: [
    {
      name: "fails the step for a comment it couldn't delete",
      law: LAW_PARTIAL,
      history: {constructed: "a deployment's PR comment can't be deleted"},
      corrupt: trace =>
        corruptRun(
          trace,
          'step',
          0,
          () =>
            'delete - 2 of 3 deployments failed to delete; see the job summary for details'
        )
    }
  ]
})

oracleProperty({
  id: 'delete-selection/preview-log',
  law: {
    statement:
      "For every listing, each run logs 'Cloudflare Workers Preview deleted, with its deployments: <id>' once for each Workers Preview it deletes whole, and no such line for any other.",
    authority:
      'Decision by Andy Kenward (GitHub andykenward), 2026-12-18: the line is promised, so a user sees which Previews went with their deployments.',
    limits: 'The line goes to the log, not the job summary.'
  },
  owns: [
    'src/delete/main.ts#run',
    'src/common/cloudflare/workers/delete.ts#deleteWorkersDeploymentPreview'
  ],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'preview deleted log',
      LAW_PREVIEW_LOG,
      value(trace, 'preview deleted log'),
      expected.runs.map(run =>
        run.previewsDeleted.map(
          id =>
            `Cloudflare Workers Preview deleted, with its deployments: ${id}`
        )
      )
    ) ?? pass,
  calibrations: [
    {
      name: 'says nothing of a Preview it deleted',
      law: LAW_PREVIEW_LOG,
      history: {
        constructed:
          "a branch's Preview holds deployments GitHub has no record of"
      },
      corrupt: trace => corruptRun(trace, 'preview deleted log', 0, () => [])
    }
  ]
})

// --- An out-of-range keep-latest past the input schema -----------------------

type Bypass = {listing: History; keepLatest: number}

const LAW_BYPASS =
  'a negative keep-latest that gets past the input schema deletes nothing'

const bypassDriver = async (
  {listing, keepLatest}: Bypass,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const world = worldAtStart(listing)
  const run = await runOnce(listing, world, keepLatest)
  observe('github deletions', sorted(run.github))
  observe('cloudflare deletions', sorted(run.cloudflare))
  observe('step passed', run.step === 'passed')
}

/** Whether keep-latest 0 would delete anything from the listing. */
const bypassDue = ({listing}: Bypass) =>
  model({...listing, keepLatest: 0, refusals: []}).runs[0]!.githubDeleted
    .length > 0

oracleProperty({
  id: 'delete-selection/keep-latest-bypass',
  law: {
    statement:
      'For every listing, a run given a negative keep-latest after the input schema has read it (as a schema that stopped checking would pass it on) fails before it deletes anything, on Cloudflare or GitHub.',
    authority:
      '.claude/rules/tiger-style.md, Assertions: "Assert the arguments at the top of a function", and "Bound numeric inputs above as well as below". Decision by Andy Kenward (GitHub andykenward), 2026-12-18: add this law for the keep-latest assertion.',
    limits:
      'Only negative integers: keep-latest above 10000 keeps every deployment, which deletes nothing either way, and a fraction (1.5) is left out because the input schema (Schema.Natural) rejects it and the assertion checks only the sign. The schema itself is judged by __tests__/delete/inputs.test.ts.'
  },
  owns: ['src/delete/main.ts#run', 'src/delete/main.ts#runDeploymentsToDelete'],
  histories: {
    arbitrary: fc.record({
      listing: arbitrary,
      keepLatest: fc.integer({min: -3, max: -1})
    }),
    runs: 10,
    fixedSeeds: [20_261_218],
    bases: 1,
    states: ['something due at keep-latest 0'],
    constructed: [
      {
        name: 'three Pages deployments',
        enters: ['something due at keep-latest 0'],
        build: (base: Bypass): Bypass => ({
          keepLatest: -1,
          listing: {
            ...base.listing,
            recent: [pagesProduction, pagesProduction, pagesProduction],
            older: {count: 0, pattern: base.listing.older.pattern},
            landsBeforePage2: [],
            environmentInput: 'none',
            product: 'both',
            refusals: []
          }
        })
      }
    ]
  },
  model: (bypass: Bypass) => ({
    reach: bypassDue(bypass) ? ['something due at keep-latest 0'] : []
  }),
  reached: (_bypass, _trace, expected: {reach: Array<string>}) =>
    expected.reach,
  driver: bypassDriver,
  timeout: 300_000,
  check: (_bypass, trace) =>
    differs(
      'github deletions',
      LAW_BYPASS,
      value(trace, 'github deletions'),
      []
    ) ??
    differs(
      'cloudflare deletions',
      LAW_BYPASS,
      value(trace, 'cloudflare deletions'),
      []
    ) ??
    differs('step passed', LAW_BYPASS, value(trace, 'step passed'), false) ??
    pass,
  calibrations: [
    {
      name: 'deletes past a negative keep-latest',
      law: LAW_BYPASS,
      history: {constructed: 'three Pages deployments'},
      corrupt: trace => corruptValue(trace, 'github deletions', () => ['R0'])
    }
  ]
})

// --- A run for a fork's commit ------------------------------------------------

/**
 * Where the run's commit is: here, in a stranger's fork, in the parent this
 * repository is a fork of, in a fork with the same owner, or in a repository
 * since deleted.
 */
const HEADS = ['own', 'fork', 'parent', 'sibling', 'gone'] as const
type Head = (typeof HEADS)[number]

/** The events whose commit may be in another repository. */
const FORK_EVENTS = ['pull_request', 'workflow_run'] as const

type ForkRun = {
  listing: History
  event: (typeof FORK_EVENTS)[number]
  head: Head
  /** Whether this repository is itself a fork of another. */
  ownIsFork: boolean
}

const LAW_FORK = "a run for a fork's commit deletes nothing"

const OWN_ID = 1

const FORK_EVENT_PATH = path.join(path.dirname(SUMMARY_PATH), 'event.json')

/** The event file: whoever owns the head, its branch is called `main`. */
const forkEvent = ({event, head, ownIsFork}: ForkRun): TriggeredBy => {
  const repositories = {
    own: {
      id: OWN_ID,
      node_id: 'R_own',
      full_name: 'owner/repo',
      fork: ownIsFork || head === 'parent'
    },
    fork: {id: 2, node_id: 'R_fork', full_name: 'stranger/repo', fork: true},
    parent: {id: 3, node_id: 'R_up', full_name: 'upstream/repo', fork: false},
    sibling: {
      id: 4,
      node_id: 'R_sib',
      full_name: 'owner/repo-fork',
      fork: true
    },
    gone: WIRE_NULL
  }
  const sha = 'b'.repeat(40)
  const payload = {
    action: event === 'pull_request' ? 'closed' : 'completed',
    repository: repositories.own,
    ...(event === 'pull_request'
      ? {
          pull_request: {
            node_id: 'PR_1',
            head: {ref: 'main', sha, repo: repositories[head]}
          }
        }
      : {
          workflow_run: {
            event: 'pull_request',
            head_branch: 'main',
            head_sha: sha,
            head_repository: repositories[head],
            pull_requests: []
          }
        })
  }
  writeFileSync(FORK_EVENT_PATH, JSON.stringify(payload))
  return {GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: FORK_EVENT_PATH}
}

const forkRunDriver = async (
  forkRun: ForkRun,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const {listing} = forkRun
  const world = worldAtStart(listing)
  const run = await runOnce(listing, world, undefined, forkEvent(forkRun))
  observe('github deletions', sorted(run.github))
  observe('cloudflare deletions', sorted(run.cloudflare))
  observe('previews deleted', sorted(run.previewsDeleted))
  observe('step', run.step)
  observe('warnings', run.warnings)
}

/** What the same run does when the commit is this repository's. */
const forkRunOwn = ({listing}: ForkRun) =>
  model({...listing, refusals: []}).runs[0]!

/** A warning that says whose commit it is, and names the branch. */
const isForkWarning = (line: string) =>
  /\bfork\b/u.test(line) && line.includes("'main'")

/** A listing the other laws construct, for a run of this repository's own. */
const ownListing =
  (event: ForkRun['event'], name: string) =>
  (base: ForkRun): ForkRun => ({
    ...base,
    head: 'own',
    event,
    listing: histories.constructed
      .find(history => history.name === name)!
      .build(base.listing)
  })

const forkRunHistory =
  (head: Head, event: ForkRun['event']) =>
  (base: ForkRun): ForkRun => ({
    ...base,
    head,
    event,
    listing: {
      ...base.listing,
      recent: [pagesProduction, pagesProduction, pagesProduction],
      older: {count: 0, pattern: base.listing.older.pattern},
      landsBeforePage2: [],
      keepLatest: 1,
      environmentInput: 'none',
      product: 'both',
      refusals: []
    }
  })

type ForkRunExpected = {
  github: Array<string>
  cloudflare: Array<string>
  previews: Array<string>
  reach: Array<string>
}

oracleProperty({
  id: 'delete-selection/fork',
  law: {
    statement:
      "For every listing, a pull_request or workflow_run run whose commit is in another repository, or in one that was deleted, deletes nothing, on Cloudflare or GitHub, passes, and warns once, naming the fork and the branch; the same run for this repository's own commit deletes, on GitHub and Cloudflare, what the selection laws say, and does not warn about a fork.",
    authority:
      'delete/README.md, "Quick start", on forks. Decisions by Andy Kenward (GitHub andykenward), 2026-12-22: forks are not supported, because of what their runs could do with the secrets; and the review finding that a fork can name a branch of this repository is to be fixed. Deleting nothing with a warning, rather than failing, follows what a run about a tag does.',
    limits:
      "The head's branch is always named main, the branch whose deployments GitHub lists here. No deletion is refused, and only the first run is judged. Only pull_request and workflow_run can carry a commit of another repository."
  },
  owns: [
    'src/delete/main.ts#run',
    'src/delete/main.ts#runList',
    'src/common/github/workflow-event/fork.ts'
  ],
  histories: {
    arbitrary: fc.record({
      listing: arbitrary,
      event: fc.constantFrom(...FORK_EVENTS),
      head: fc.constantFrom(...HEADS),
      ownIsFork: fc.boolean()
    }),
    runs: 20,
    fixedSeeds: [20_261_222],
    bases: 2,
    states: FORK_EVENTS.flatMap(event => [
      ...HEADS.map(head => `${head}, ${event}, something due`),
      `own, ${event}, a Preview deleted whole`,
      `own, ${event}, a Preview kept`
    ]),
    constructed: FORK_EVENTS.flatMap(event => [
      ...HEADS.map(head => ({
        name: `${head} commit, ${event}`,
        enters: [`${head}, ${event}, something due`],
        build: forkRunHistory(head, event)
      })),
      {
        name: `own commit, ${event}, another branch's Preview too`,
        enters: [`own, ${event}, a Preview deleted whole`],
        build: ownListing(event, 'another branch deploys to the Preview')
      },
      {
        name: `own commit, ${event}, a Preview with one to keep`,
        enters: [`own, ${event}, a Preview kept`],
        build: ownListing(
          event,
          "a window's deployment shares a Preview with one due"
        )
      }
    ])
  },
  model: (forkRun: ForkRun): ForkRunExpected => {
    const own = forkRunOwn(forkRun)
    const {head, event} = forkRun
    const isOwn = head === 'own'
    return {
      github: isOwn ? own.githubDeleted : [],
      cloudflare: isOwn ? own.cloudflareDeleted : [],
      previews: isOwn ? own.previewsDeleted : [],
      reach: [
        ...(own.githubDeleted.length > 0 ? ['something due'] : []),
        ...(isOwn && own.previewsDeleted.length > 0
          ? ['a Preview deleted whole']
          : []),
        ...(isOwn && own.previewKept.length > 0 ? ['a Preview kept'] : [])
      ].map(state => `${head}, ${event}, ${state}`)
    }
  },
  reached: (_forkRun, _trace, expected: ForkRunExpected) => expected.reach,
  driver: forkRunDriver,
  timeout: 300_000,
  check: ({head}, trace, expected) => {
    const warnings = value(trace, 'warnings') as Array<string>
    const forkWarnings = warnings.filter(line => isForkWarning(line))
    return (
      differs(
        'github deletions',
        LAW_FORK,
        value(trace, 'github deletions'),
        expected.github
      ) ??
      differs(
        'cloudflare deletions',
        LAW_FORK,
        value(trace, 'cloudflare deletions'),
        expected.cloudflare
      ) ??
      differs(
        'previews deleted',
        LAW_FORK,
        value(trace, 'previews deleted'),
        expected.previews
      ) ??
      differs('step', LAW_FORK, value(trace, 'step'), 'passed') ??
      differs(
        'warnings',
        LAW_FORK,
        // For another repository's commit, the one warning is all it says.
        head === 'own' ? forkWarnings : [warnings.length, forkWarnings.length],
        head === 'own' ? [] : [1, 1]
      ) ??
      pass
    )
  },
  calibrations: [
    {
      name: "deletes this repository's main for a fork's main",
      law: LAW_FORK,
      history: {constructed: 'fork commit, workflow_run'},
      corrupt: trace => corruptValue(trace, 'github deletions', () => ['R0'])
    },
    {
      name: 'says nothing about the fork',
      law: LAW_FORK,
      history: {constructed: 'gone commit, pull_request'},
      corrupt: trace => corruptValue(trace, 'warnings', () => [])
    },
    {
      name: 'takes a whole Preview, with a deployment to keep, on a pull request',
      law: LAW_FORK,
      history: {
        constructed: 'own commit, pull_request, a Preview with one to keep'
      },
      corrupt: trace =>
        corruptValue(trace, 'previews deleted', () => ['preview-a'])
    }
  ]
})

// --- Deletions run 5 at a time ------------------------------------------------

/** `DELETE_CONCURRENCY` in src/delete/main.ts, as the README states it. */
const DELETIONS_IN_FLIGHT_MAX = 5

const LAW_CONCURRENCY = 'deletions run 5 at a time'

oracleProperty({
  id: 'delete-selection/concurrency',
  law: {
    statement:
      'For every listing, each run has at most 5 deletions in flight at once, and exactly min(n, 5) when it deletes n deployments.',
    authority:
      'delete/README.md, What it deletes (flowchart: "For each, 5 at a time"); .claude/rules/action-runtime.md, Delete step 2. Decision by Andy Kenward (GitHub andykenward), 2026-12-18: add a law for it.',
    limits:
      'A deletion is in flight from its first request to its last, and each sends one request at a time. The stand-in answers each request after one macrotask, so the 5 a run starts together overlap; real latency is not modelled.'
  },
  owns: ['src/delete/main.ts#run'],
  histories,
  model: history => model(history),
  reached,
  driver,
  timeout: 300_000,
  check: (_history, trace, expected) =>
    differs(
      'deletions in flight',
      LAW_CONCURRENCY,
      value(trace, 'deletions in flight'),
      expected.runs.map(run =>
        Math.min(run.rows.length, DELETIONS_IN_FLIGHT_MAX)
      )
    ) ?? pass,
  calibrations: [
    {
      name: 'deletes one at a time',
      law: LAW_CONCURRENCY,
      history: {constructed: 'a deletion is refused'},
      corrupt: trace => corruptRun(trace, 'deletions in flight', 0, () => 1)
    }
  ]
})
