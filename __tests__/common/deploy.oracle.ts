/**
 * This oracle owns which pull request a deploy comments on, what the comment
 * says, and what the GitHub Deployment records of it, checked on what
 * `runDeploy` sends to GitHub. It also owns the refusal of a run whose commit
 * is in a fork, and what a run that ends early leaves behind. It owns
 * `src/common/deploy.ts`, `src/common/github/comment.ts`,
 * `createGitHubDeployment` and, with `context.oracle.ts`, the event
 * fields they read in `src/common/github/workflow-event/types.ts`.
 *
 * ```ts
 * runDeploy({deploy, pullRequestNumber: undefined, …})
 * // → fails before `deploy` starts, when a fork's pull request started the run
 * // → comments on nothing, with a notice, when only a fork's `main` has a pull request for a dispatch of `main`
 * // → comments on #12, when workflow_run lists this repository's #12 and a #1 that is in someone's fork
 * // → posts the URLs and the end of the output, when all of it doesn't fit
 * // → warns, and records the deployment with no comment id, when GitHub refuses the comment
 * // → warns, and records the deployment with an error status, when the run is cancelled once Cloudflare has it
 * // → records the deployment, when the run is cancelled during the comment and GitHub never answers that
 * ```
 *
 * Which pull request is number 1? A `workflow_run` lists the pull requests
 * whose head is its branch, and one that merges this repository's `main` into
 * a fork is on the list, numbered in that fork. Looked up here, its number is
 * an unrelated pull request, often merged years ago. A lookup by branch name
 * has the mirror problem: a pull request from a fork's `main` has the head
 * `main` too.
 *
 * Three parts decide every deploy. The head: the repository the run's commit
 * is in: this one, another (a stranger's fork, the parent, the same owner's),
 * or one that is gone. The candidates: the pull
 * requests of this repository that the run's row of the README's table names,
 * with what that row does when there are none or several. The room: GitHub
 * takes a comment of at most 65,536 characters, and the detail lines come
 * first.
 *
 * The laws. Forks are refused: for every `pull_request` or `workflow_run` run
 * whose head is in another repository, or in none, the deploy fails before its
 * deploy step starts, saying so, whatever `pr-number` says (Decision by Andy
 * Kenward (GitHub andykenward), 2026-12-22: fork pull requests are not
 * supported, because their code would run with the Cloudflare token). Right
 * pull request: for every other run, the comment goes to the candidate the
 * table names ("Which pull request gets the comment", README.md) and to nothing
 * else; with none, the step log says so, a dispatch adds a notice, and a
 * `pr-number` or a `workflow_run` fails the step and stops the upload. A
 * dispatch of a tag has no candidates, one of a branch looks at the first 100
 * open pull requests on its name, forks' included, and a `workflow_run` that a
 * push started deploys without a comment when its branch has none, not even at
 * a newer commit, and the branch itself has not moved on either, so an older
 * build never replaces a newer one (Decisions by Andy Kenward, 2026-12-22). A
 * lookup GitHub refuses and a missing GitHub Environment stop the upload and
 * fail the step too. The comment arrives: every comment fits the limit and has
 * every detail line, both URLs among them. Output shown as is: the comment
 * shows wrangler's output unchanged in one code block that nothing in it can
 * close, or not at all when `wrangler-comment-output` is `false`; one that
 * doesn't fit keeps as much of its end as does, never half a character, under a
 * line that says it was cut. The record matches the comment: every deploy that
 * succeeds records one GitHub Deployment, in the environment, with the URL and
 * a success status that links to it and to its build log, holding the posted comment's id, or none when GitHub
 * refused it or gave no id. A refusal only warns ("If posting the comment
 * fails, the step warns and carries on", README.md). A deploy step that reports
 * a failure fails the run with its own reason, and neither comments nor records.
 * A run cut short leaves no orphan: for every run that ends before the comment
 * by the job's cancel, a failed check, a bug in the deploy step or wrangler's
 * time limit, either wrangler is stopped before it uploads, or the deployment
 * it created, reported or not, even while it was being stopped, is recorded
 * with an error status, so the delete action can find it, and one warning names
 * it and says which of these ended the run. When GitHub refuses the record the
 * warning says where to delete it, when GitHub refuses only the status it says
 * so, and when nobody knows whether there is a deployment it says why, as for a
 * Workers production deployment that wrangler hadn't reported, which nothing
 * looks for. A GitHub that never answers has refused, and the warning is there
 * before the runner kills a cancelled job; one that takes 2 seconds is waited
 * for (Decisions by Andy Kenward, 2026-12-22, and on production, 2026-12-23). A
 * late cancel loses nothing: for every run cancelled after its deploy step,
 * while it comments or records, the deployment is recorded as the success it
 * is, or one warning links to it, before the runner kills the job, even if
 * GitHub never answers the comment (Decision by Andy Kenward, 2026-12-23).
 *
 * How the oracle knows. A history is this repository's pull requests, those
 * of others that merge its branches, a run, the inputs, wrangler's output and
 * how GitHub answers. The stand-in GitHub runs the real queries against a
 * small schema, so a field production doesn't ask for isn't there to read,
 * and it refuses a comment over the limit as GitHub does. The driver writes
 * the event file a runner would, and its deploy step uploads until every
 * request has been answered, so a failed lookup finds it unfinished, unless
 * GitHub holds its answers to the checks: then they come at the cut, one after
 * the other, or never. An environment it gave is not asked for again.
 * An upload counts as stopped only once its signal says so. A step that runs out
 * of time fails with what the real `runWrangler` fails with. The run's moments
 * are in one order, uploading, created, reported, over, and the model asks what
 * ends it first. The clock is the driver's, and moves only while GitHub is slow
 * with a record or silent. The runner kills a cancelled job 10 seconds after its
 * signal, of which wrangler may have had 2 and Cloudflare 4, so a run cut short
 * that still waits 4 seconds into its record is killed. One cancelled later has
 * all 10 for its comment and its record. The
 * model reads the head and the candidates off the history, never off the
 * event file. The check reads the code block by CommonMark's rules, and
 * tries one more character to see that a cut one was full.
 *
 * Limits. The limit is counted in UTF-16 units; GitHub's own message says
 * "characters", so a comment full of emoji may be cut earlier than GitHub
 * needs. A `workflow_run` that neither a push nor a pull request started fails
 * with no candidates, as one a pull request started does. GitHub always accepts
 * the deployment of a run that isn't cut short. A comment posted without an id
 * isn't judged for a warning. The check reads backtick fences only, and wants
 * the shortest safe one when output is cut. Pull requests come in the order
 * GitHub lists them; a query that asks for another isn't understood. The output
 * is found by its heading, and the line about a cut by the word "cut", in plain
 * words. A `workflow_run` names no ref type, so one started by pushing a tag
 * isn't told from one for a branch of that name. A branch that moves on after
 * GitHub is asked is not seen. The deploy step is a stand-in: how a product
 * passes on what wrangler reported, and asks Cloudflare for what it hadn't, is
 * in its unit tests. There, a Preview's is not looked up without the Worker's
 * name in the inputs, nor a production one's at all, which a warning says, and one that another run made of the
 * same commit and branch meanwhile can be taken for this run's. A build that
 * Cloudflare doesn't finish in 10 minutes is a failure the deploy step reports,
 * so it records nothing. The signals, a second one included, are in
 * run.test.ts, and that stopping the upload stops every wrangler process in
 * utils.test.ts. A GitHub that takes the record without saying so is warned about
 * as one that doesn't take it. Nothing limits the wait for the comment, or for
 * the record, of a run that is never cancelled.
 */

import type {DocumentNode} from 'graphql'

import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'

import {info, notice, warning} from '@actions/core'
import {differs, oracleProperty, pass, violation} from '@tanstack/oracles'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import {TestClock} from 'effect/testing'
import fc from 'fast-check'
import {buildSchema, execute, GraphQLError, parse, validate} from 'graphql'
import {afterAll, vi} from 'vitest'

import type {
  runWrangler as runWranglerOriginal,
  WranglerTimeout
} from '@/common/cloudflare/wrangler.js'
import type {runDeploy as runDeployOriginal} from '@/common/deploy.js'
import type {
  Deployment,
  TrackDeployment as TrackDeploymentOriginal
} from '@/common/deployment.js'
import type {CommonLayer as CommonLayerOriginal} from '@/common/layer.js'

import {errorMessage} from '@/common/errors.js'
import {execFileAsync} from '@/common/utils.js'

vi.mock(import('@actions/core'))
// Only `execFileAsync` is replaced: no history runs wrangler.
vi.mock(import('@/common/utils.js'))

const LAW_FORK = 'deploy-comment/forks refused'
const LAW_TARGET = 'deploy-comment/right pull request'
const LAW_ARRIVES = 'deploy-comment/comment arrives'
const LAW_OUTPUT = 'deploy-comment/output as is'
const LAW_RECORD = 'deploy-comment/record matches comment'
const LAW_CUT = 'deploy-comment/run cut short leaves no orphan'
const LAW_LATE = 'deploy-comment/late cancel loses nothing'

// --- Histories ---------------------------------------------------------------

/**
 * Where a commit is: this repository, a stranger's fork of it, the parent it
 * is itself a fork of, a fork with the same owner, or a repository since
 * deleted.
 */
type Head = 'own' | 'fork' | 'parent' | 'sibling' | 'gone'

/** A pull request in this repository, numbered by its place in the list. */
type Pull = {
  branch: string
  from: 'own' | 'fork'
  open: boolean
  /** Whether its head is the run's commit, or has moved on. */
  current: boolean
}

/** A pull request in someone's fork that merges this repository's branch. */
type Foreign = {number: number; branch: string; current: boolean}

type Run =
  | {kind: 'pull_request'; from: Head; action: string}
  | {kind: 'workflow_dispatch'; refType: 'heads' | 'tags'; name: string}
  | {kind: 'workflow_run'; by: string; from: Head; branch: string}
  | {kind: 'push' | 'create' | 'delete'; name: string}

/** Wrangler's output: written out, or built around the longest one that fits. */
type Output =
  | {size: 'short'; text: ReadonlyArray<string>}
  | {size: 'long'; fill: string; past: number; tail: ReadonlyArray<string>}

type History = {
  run: Run
  pulls: ReadonlyArray<Pull>
  /** Fork pull requests on the run's branch name, listed before `pulls`. */
  crowd: number
  foreign: ReadonlyArray<Foreign>
  /** GitHub types the entries of a list of pull requests as nullable. */
  nullEntry: boolean
  pullRequestNumber: number | undefined
  /**
   * Where a `workflow_run`'s branch is now. A pushed tag starts one too, named
   * by the tag, so there may be no such branch.
   */
  tip: 'the commit' | 'a newer commit' | 'no branch'
  /** How GitHub answers a lookup of pull requests, or of that branch. */
  lookup:
    | 'answers'
    | 'refuses'
    | 'refuses twice'
    | 'breaks'
    | 'is empty'
    | 'has no nodes'
    | 'has no repository'
    | 'has no data'
  /** How GitHub answers the comment. */
  answer:
    | 'posted'
    | 'refused'
    | 'breaks'
    | 'offline'
    | 'no data'
    | 'no payload'
    | 'no edge'
    | 'no node'
  /** Why GitHub refuses the comment, or the record, when it does. */
  refusal: keyof typeof REFUSALS
  output: Output
  commentOutput: boolean
  /** What is deployed: a Pages site, or a Worker's Preview or production. */
  product: 'pages' | 'preview' | 'production'
  /**
   * How the deploy step ends by itself, once every request GitHub doesn't hold
   * has been answered: a failure it reports, a bug, or wrangler's time limit.
   */
  deploy: 'succeeds' | 'fails' | 'crashes' | 'times out'
  /** When a step that doesn't succeed ends, if nothing cut it short by then. */
  ends: 'uploading' | 'created' | 'reported'
  environment: 'exists' | 'missing'
  /**
   * When the run is cut short, by a check that fails or else by the job's
   * cancel: before the upload ends (wrangler, being stopped, may still report a
   * deployment), once Cloudflare has the deployment but wrangler hasn't
   * reported it, once it has, or once the deploy step is over. A cancel also
   * comes while the comment or the record is sent, which it doesn't cut short.
   */
  cut:
    | 'never'
    | 'uploading'
    | 'stopping'
    | 'created'
    | 'reported'
    | 'over'
    | 'commenting'
    | 'recording'
  /**
   * How long GitHub takes to answer the checks: not beyond the upload, until
   * the cut, so a check that fails is what cuts the run short, or past it.
   */
  held: 'no' | 'until the cut' | 'past the cut'
  /** Which check GitHub answers first, of those it holds until the cut. */
  answersFirst: 'the environment' | 'the lookup'
  /** Whether Cloudflare says what it has, asked before wrangler's report. */
  cloudflare: 'answers' | 'gives no answer' | 'answers nonsense'
  /**
   * Whether GitHub, sent the comment, never answers it. Only a cancel ends that
   * wait, so it counts only for a run cancelled while the comment is sent.
   */
  unheard: boolean
  /** What GitHub refuses of the record of a run cut short, or cancelled late. */
  record:
    | 'nothing'
    | 'the deployment'
    | 'its status'
    | 'the environment'
    // It answers without an error, but the answer stops short of an id.
    | 'the data'
    | 'the payload'
    | 'the id'
  /** Whether it refuses that by never answering, instead of with an error. */
  silent: boolean
  /** What of the comment or that record GitHub takes 2 seconds to answer. */
  slow:
    | 'nothing'
    | 'the comment'
    | 'the environment'
    | 'the deployment'
    | 'its status'
  /**
   * What the deploy step says it deployed, should the run be cut short. Only a
   * bug makes it anything but whole, and then it can't be recorded.
   */
  tracked: 'whole' | keyof typeof MALFORMED
  /** Whether this repository is itself a fork of another. */
  ownIsFork: boolean
}

/** What a record can't be made of. */
const MALFORMED = {
  'without an id': (deployment: Deployment): Deployment => ({
    ...deployment,
    id: '',
    cloudflare: {...deployment.cloudflare, id: ''}
  }),
  'with two ids': (deployment: Deployment): Deployment => ({
    ...deployment,
    id: 'another'
  }),
  'without a URL': (deployment: Deployment): Deployment => ({
    ...deployment,
    url: ''
  }),
  'without a log URL': (deployment: Deployment): Deployment => ({
    ...deployment,
    logUrl: ''
  })
} as const

/** Reasons GitHub refuses a comment or a record, by GraphQL error type: its message. */
const REFUSALS = {
  RATE_LIMITED: 'API rate limit exceeded',
  // A token without `pull-requests: write`.
  FORBIDDEN: 'Resource not accessible by integration',
  // The pull request is gone, or the token can't see it.
  NOT_FOUND: 'Could not resolve to a node with the global id',
  // A locked conversation, say.
  UNPROCESSABLE: 'Unable to create comment because issue is locked'
} as const

/** The other events that trigger workflows, by GitHub's table of them. */
const OTHER_STARTERS = [
  'branch_protection_rule',
  'check_run',
  'check_suite',
  'create',
  'delete',
  'deployment',
  'deployment_status',
  'discussion',
  'discussion_comment',
  'fork',
  'gollum',
  'image_version',
  'issue_comment',
  'issues',
  'label',
  'merge_group',
  'milestone',
  'page_build',
  'public',
  'pull_request_review',
  'pull_request_review_comment',
  'pull_request_target',
  'registry_package',
  'release',
  'repository_dispatch',
  'schedule',
  'status',
  'watch',
  'workflow_dispatch',
  'workflow_run'
] as const

const BRANCHES = ['main', 'dev', 'v1'] as const
const branch = fc.constantFrom(...BRANCHES)
const fragment = fc.constantFrom(
  'x',
  '\n',
  '`',
  '```',
  '~~~',
  ' ',
  '\r',
  '🌎',
  'é',
  '\uD83C',
  '\uDF0E',
  '@everyone',
  '</code>'
)
const fragments = fc.array(fragment, {maxLength: 8})

const run: fc.Arbitrary<Run> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('pull_request' as const),
      from: fc.constantFrom(
        'own',
        'own',
        'own',
        'fork',
        'parent',
        'sibling',
        'gone'
      ),
      action: fc.constantFrom('opened', 'synchronize', 'closed')
    })
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('workflow_dispatch' as const),
      refType: fc.constantFrom('heads', 'heads', 'tags'),
      name: branch
    })
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('workflow_run' as const),
      by: fc.oneof(
        fc.constantFrom('push', 'push', 'pull_request'),
        fc.constantFrom(...OTHER_STARTERS)
      ),
      from: fc.constantFrom(
        'own',
        'own',
        'own',
        'own',
        'fork',
        'parent',
        'sibling',
        'gone'
      ),
      branch
    })
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constantFrom('push', 'create', 'delete'),
      name: branch
    })
  }
)

const arbitrary: fc.Arbitrary<History> = fc.record({
  run,
  pulls: fc.array(
    fc.record({
      branch,
      from: fc.constantFrom('own', 'own', 'fork'),
      open: fc.boolean(),
      current: fc.boolean()
    }),
    {maxLength: 6}
  ),
  crowd: fc.constantFrom(0, 0, 0, 1, 96, 99, 100),
  foreign: fc.array(
    fc.record({
      number: fc.integer({min: 1, max: 5}),
      branch,
      current: fc.boolean()
    }),
    {maxLength: 3}
  ),
  nullEntry: fc.boolean(),
  pullRequestNumber: fc.constantFrom(undefined, undefined, undefined, 1, 2, 9),
  tip: fc.constantFrom('the commit', 'a newer commit', 'no branch'),
  lookup: fc.constantFrom(
    'answers',
    'answers',
    'answers',
    'answers',
    'refuses',
    'refuses twice',
    'breaks',
    'is empty',
    'has no nodes',
    'has no repository',
    'has no data'
  ),
  answer: fc.constantFrom(
    'posted',
    'posted',
    'posted',
    'refused',
    'breaks',
    'offline',
    'no data',
    'no payload',
    'no edge',
    'no node'
  ),
  refusal: fc.constantFrom(
    'RATE_LIMITED',
    'FORBIDDEN',
    'NOT_FOUND',
    'UNPROCESSABLE'
  ),
  output: fc.oneof(
    {
      weight: 6,
      arbitrary: fc.record({
        size: fc.constant('short' as const),
        text: fragments
      })
    },
    {
      weight: 1,
      arbitrary: fc.record({
        size: fc.constant('long' as const),
        fill: fc.constantFrom(
          'x',
          '🌎',
          '🌎x',
          '\uFFFF',
          '`',
          'line\n',
          '```\n'
        ),
        past: fc.oneof(
          fc.integer({min: -2, max: 200}),
          fc.constantFrom(5000, 70_000)
        ),
        tail: fragments
      })
    }
  ),
  commentOutput: fc.constantFrom(true, true, true, false),
  product: fc.constantFrom('pages', 'preview', 'production'),
  deploy: fc.constantFrom(
    'succeeds',
    'succeeds',
    'succeeds',
    'succeeds',
    'succeeds',
    'fails',
    'crashes',
    'times out'
  ),
  ends: fc.constantFrom('uploading', 'created', 'reported'),
  environment: fc.constantFrom(
    'exists',
    'exists',
    'exists',
    'exists',
    'exists',
    'missing'
  ),
  cut: fc.constantFrom(
    'never',
    'never',
    'never',
    'never',
    'uploading',
    'stopping',
    'created',
    'reported',
    'over',
    'commenting',
    'recording'
  ),
  held: fc.constantFrom('no', 'no', 'until the cut', 'past the cut'),
  answersFirst: fc.constantFrom('the environment', 'the lookup'),
  cloudflare: fc.constantFrom(
    'answers',
    'answers',
    'gives no answer',
    'answers nonsense'
  ),
  record: fc.constantFrom(
    'nothing',
    'nothing',
    'the deployment',
    'its status',
    'the environment',
    'the data',
    'the payload',
    'the id'
  ),
  silent: fc.constantFrom(false, false, true),
  unheard: fc.boolean(),
  slow: fc.constantFrom(
    'nothing',
    'nothing',
    'the comment',
    'the environment',
    'the deployment',
    'its status'
  ),
  tracked: fc.constantFrom(
    'whole',
    'whole',
    'whole',
    'whole',
    'whole',
    'whole',
    'without an id',
    'with two ids',
    'without a URL',
    'without a log URL'
  ),
  ownIsFork: fc.boolean()
})

// --- The world a history describes -------------------------------------------

const HEAD_SHA = 'a'.repeat(40)
const MOVED_SHA = 'b'.repeat(40)
/** The default branch's tip, which `GITHUB_SHA` names on a `workflow_run`. */
const TIP_SHA = 'c'.repeat(40)
/** The merge of a pull request, which `GITHUB_SHA` names on its event. */
const MERGE_SHA = 'd'.repeat(40)

/** The number of the pull request a `pull_request` event is about. */
const EVENT_PULL_NUMBER = 100

const DEPLOYMENTS: Record<History['product'], Deployment> = {
  pages: {
    product: 'Cloudflare Pages',
    id: 'd1',
    url: 'https://206e215c.site.pages.dev',
    alias: 'https://dev.site.pages.dev',
    environment: 'preview',
    name: 'site',
    logUrl: 'https://dash.cloudflare.com/acc/pages/view/site/d1',
    cloudflare: {id: 'd1', accountId: 'acc', projectName: 'site'}
  },
  preview: {
    product: 'Cloudflare Workers',
    id: 'p1',
    url: 'https://p1-api.example.workers.dev',
    alias: 'https://dev-api.example.workers.dev',
    environment: 'preview',
    name: 'api',
    logUrl: 'https://dash.cloudflare.com/acc/workers/services/view/api',
    cloudflare: {
      id: 'p1',
      accountId: 'acc',
      workerName: 'api',
      environment: 'preview',
      previewId: 'preview-of-dev'
    }
  },
  production: {
    product: 'Cloudflare Workers',
    id: 'v1',
    url: 'https://example.com',
    alias: 'https://api.example.com',
    environment: 'production',
    name: 'api',
    logUrl: 'https://dash.cloudflare.com/acc/workers/services/view/api',
    cloudflare: {
      id: 'v1',
      accountId: 'acc',
      workerName: 'api',
      environment: 'production'
    }
  }
}

const pullId = (number: number) => `PR_${number}`

/** The comment's detail lines, as `comment.test.ts` and the README show them. */
const detailLines = ({
  run: {kind},
  product
}: History): ReadonlyArray<string> => {
  const deployment = DEPLOYMENTS[product]
  return [
    `## ${deployment.product} Deployment`,
    `**Event Name:** ${kind}`,
    `**Environment:** ${deployment.environment}`,
    `**${product === 'pages' ? 'Project' : 'Worker'}:** ${deployment.name}`,
    `**Built with commit:** ${kind === 'pull_request' ? MERGE_SHA : HEAD_SHA}`,
    `**Preview URL:** ${deployment.url}`,
    `**Branch Preview URL:** ${deployment.alias}`
  ]
}

const COMMENT_LIMIT = 65_536
const OUTPUT_HEADING = '### Wrangler Output'

/** The fence `text` needs: longer than any run of backticks in it. */
const fenceLength = (text: string) =>
  Math.max(
    3,
    ...Array.from(text.matchAll(/`+/g), ([ticks]) => ticks.length + 1)
  )

/** A code block's length: its text, a fence on each side, and two newlines. */
const blockLength = (text: string) => text.length + 2 * fenceLength(text) + 2

/** Everything before the code block of a comment that shows all its output. */
const beforeBlock = (history: History) =>
  [...detailLines(history), '', OUTPUT_HEADING, ''].join('\n')

const outputCache = new Map<string, string>()

/** Wrangler's output. A long one is `past` fills longer than the longest that fits. */
const outputOf = (history: History): string => {
  const {output} = history
  if (output.size === 'short') {
    return output.text.join('')
  }
  const tail = output.tail.join('')
  const room = COMMENT_LIMIT - beforeBlock(history).length
  const key = JSON.stringify([room, output.fill, output.past, tail])
  const cached = outputCache.get(key)
  if (cached !== undefined) {
    return cached
  }
  // The longest that fits, by halving: a longer text needs a longer block.
  let [fits, over] = [0, COMMENT_LIMIT]
  while (over - fits > 1) {
    const count = Math.floor((fits + over) / 2)
    if (blockLength(output.fill.repeat(count) + tail) <= room) {
      fits = count
    } else {
      over = count
    }
  }
  const text = output.fill.repeat(Math.max(0, fits + output.past)) + tail
  outputCache.set(key, text)
  return text
}

// --- Model -------------------------------------------------------------------

type Target =
  | {is: 'refused'}
  | {is: 'unsupported'}
  /** The step fails; its message holds one of `naming`. */
  | {is: 'failure'; naming: ReadonlyArray<string>}
  /** The deploy step fails on its own, and the run fails with its reason. */
  | {is: 'deploy failed'}
  /** It crashes or runs out of time, and the run fails with that reason. */
  | {is: 'deploy stopped'; tag: 'defect' | 'failure'; naming: string}
  /** The job's cancel cuts the run short. */
  | {is: 'cancelled'}
  | {is: 'none'; notice: string | undefined}
  | {is: 'pull request'; id: string}

/** What becomes of the record of a deployment, and what says so. */
type Told = {
  told: 'nothing' | 'recorded' | 'without status' | 'refused' | 'unknown'
  /** What the warning about it has to say. */
  naming: ReadonlyArray<string>
}

/** What a run cut short leaves on Cloudflare. */
type Left = Told & {isUploaded: boolean}

type Expected = {
  target: Target
  /** Set when the run is cut short before the comment. */
  left: Left | undefined
  /** Set when the run is cancelled later: what becomes of its record. */
  late: Told | undefined
  details: ReadonlyArray<string>
  output: string | undefined
  /** Whether GitHub posts the comment, refuses it, or answers without an id. */
  comment: 'posted' | 'refused' | 'no id' | undefined
  /** What the warning about a refused comment has to say. */
  refusal: string
  reach: ReadonlyArray<string>
}

/** Why Cloudflare can't say whether there is a deployment, when it can't. */
const NO_ANSWER = 'Cloudflare is unavailable'
/** Why nobody asks for a Workers production deployment. */
const NOT_ASKED = 'a production deployment is not looked up'
/** The bug an answer nobody expected runs into. */
const NONSENSE = 'the answer has no deployment id'
/** The reasons the stand-in GitHub gives for a refused or broken lookup. */
const REFUSAL = REFUSALS.RATE_LIMITED
const BREAKAGE = '502'
/** Why the deploy step fails, when it does. */
const DEPLOY_FAILURE = 'wrangler exited with code 1'
/** What a GitHub Deployment is refused for when GitHub gives it no id. */
const NO_ID = 'id is required'
/** What it is refused for when GitHub never answers. */
const SILENCE = 'GitHub gave no answer'
/** A bug in the deploy step, and what a wrangler out of time says. */
const DEPLOY_CRASH = 'the deploy step has a bug'
const DEPLOY_TIMEOUT = 'Wrangler: timed out after'
const NO_ENVIRONMENT = 'GitHub Environment: Not created for preview'

/** A row of the README's table: who may get the comment, and what else happens. */
type Row = {
  candidates: ReadonlyArray<string>
  none: Target
  several: Target | 'the first'
  /** The request to GitHub it takes: for a candidate's id, or on the branch. */
  asks: 'by number' | 'by branch' | undefined
}

const quiet: Target = {is: 'none', notice: undefined}

const NO_MATCH =
  'No pull request found in workflow_run event matching head branch and sha'
const SEVERAL_MATCHES =
  'Multiple pull requests found in workflow_run event matching head branch and sha'

/** Names the branch and the commit it has left behind. */
const movedOn = (name: string) =>
  `branch '${name}' is no longer at commit ${HEAD_SHA}`

const notFound = (number: number | undefined) =>
  `No pull request node id found for pr-number input: ${number}`

/** The open pull requests a dispatch looks at: the first ones GitHub lists. */
const LISTED_MAX = 100

/** Whether a pull request is an open one from this repository's `name`. */
const isOwnOpen = (name: string) => (pull: Pull) =>
  pull.open && pull.from === 'own' && pull.branch === name

const rowOf = (history: History): Row => {
  const {run: event, pulls, crowd, nullEntry, pullRequestNumber} = history
  const numbered = pulls.map((pull, index) => ({
    ...pull,
    id: pullId(index + 1)
  }))
  if (pullRequestNumber !== undefined) {
    const found = numbered[pullRequestNumber - 1]
    return {
      candidates: found ? [found.id] : [],
      none: {
        is: 'failure',
        naming: [notFound(pullRequestNumber)]
      },
      several: 'the first',
      asks: 'by number'
    }
  }
  const headed = (name: string) => numbered.filter(isOwnOpen(name))
  switch (event.kind) {
    case 'pull_request': {
      return {
        candidates:
          event.action === 'closed' ? [] : [pullId(EVENT_PULL_NUMBER)],
        none: quiet,
        several: 'the first',
        asks: undefined
      }
    }
    case 'workflow_dispatch': {
      const isBranch = event.refType === 'heads'
      // The crowd, and a null, are listed before these and use up the list.
      const listed = numbered
        .filter(pull => pull.open && pull.branch === event.name)
        .slice(0, Math.max(0, LISTED_MAX - crowd - (nullEntry ? 1 : 0)))
      return {
        candidates: isBranch
          ? listed.filter(pull => pull.from === 'own').map(({id}) => id)
          : [],
        none: {is: 'none', notice: event.name},
        several: 'the first',
        asks: isBranch ? 'by branch' : undefined
      }
    }
    case 'workflow_run': {
      if (event.by === 'push' && headed(event.branch).length === 0) {
        // Its branch alone says whether the run is out of date.
        const isBehind =
          history.lookup === 'answers' && history.tip === 'a newer commit'
        return {
          candidates: [],
          none: isBehind
            ? {is: 'failure', naming: [movedOn(event.branch)]}
            : quiet,
          several: 'the first',
          asks: 'by branch'
        }
      }
      return {
        candidates: headed(event.branch)
          .filter(pull => pull.current)
          .map(({id}) => id),
        // A pull request that has moved on is still the branch's: this run is
        // out of date, and would replace what the newer commit deployed.
        none: {is: 'failure', naming: [NO_MATCH]},
        several: {is: 'failure', naming: [SEVERAL_MATCHES]},
        asks: 'by number'
      }
    }
    default: {
      return {
        candidates: [],
        none: quiet,
        several: 'the first',
        asks: undefined
      }
    }
  }
}

/** Whether the run's commit is somewhere other than this repository. */
const isForeignHead = ({run: event}: History) =>
  'from' in event && event.from !== 'own'

/** Whether a lookup is answered without the pull requests it asked for. */
const isBare = ({lookup}: History) => lookup.startsWith('has no')

/** What the run's row owes, if nothing but the lookup can fail. */
const rowTarget = (history: History): Target => {
  const {run: event, lookup, pullRequestNumber} = history
  if (event.kind === 'create' || event.kind === 'delete') {
    return {is: 'unsupported'}
  }
  if (isForeignHead(history)) {
    return {is: 'refused'}
  }
  const {candidates, none, several, asks} = rowOf(history)
  const [first] = candidates
  // Only a lookup by number needs a candidate first, unless it is the input's.
  const looksUp =
    asks === 'by branch' ||
    (asks === 'by number' &&
      (pullRequestNumber !== undefined || candidates.length === 1))
  if (looksUp && lookup === 'breaks') {
    return {is: 'failure', naming: [BREAKAGE]}
  }
  if (looksUp && lookup.startsWith('refuses')) {
    return {is: 'failure', naming: [REFUSAL]}
  }
  if (looksUp && lookup !== 'answers') {
    return asks === 'by number' && pullRequestNumber === undefined
      ? {is: 'failure', naming: ['workflow_run']}
      : none
  }
  if (first === undefined) {
    return none
  }
  return candidates.length > 1 && several !== 'the first'
    ? several
    : {is: 'pull request', id: first}
}

/** The order of the moments a run can end at, before its comment. */
const MOMENTS = {uploading: 0, stopping: 0, created: 1, reported: 2} as const

const isMoment = (cut: History['cut']): cut is keyof typeof MOMENTS =>
  cut in MOMENTS

/**
 * Whether the deploy step ends by itself before the cut. In the same moment the
 * cut comes first.
 */
const endsItself = ({deploy, ends, cut}: History) =>
  deploy !== 'succeeds' && (!isMoment(cut) || MOMENTS[ends] < MOMENTS[cut])

/**
 * Whether GitHub answered the environment check before the run ended: not when
 * it still held the answer then, or when a lookup it answered first failed.
 */
const isEnvironmentKnown = (history: History) => {
  const {held, cut, answersFirst} = history
  if (held === 'no') {
    return true
  }
  const isCancelledFirst =
    held === 'past the cut' && (isMoment(cut) || cut === 'over')
  return (
    !endsItself(history) &&
    !isCancelledFirst &&
    (answersFirst === 'the environment' || rowTarget(history).is !== 'failure')
  )
}

/**
 * What Cloudflare has, and wrangler has reported, when the run is cut short, or
 * the deploy step ends by itself.
 */
const CUTS = {
  uploading: {isUploaded: false, isReported: false},
  stopping: {isUploaded: true, isReported: true},
  created: {isUploaded: true, isReported: false},
  reported: {isUploaded: true, isReported: true},
  over: {isUploaded: true, isReported: true}
} as const

/** What becomes of a record that GitHub is asked to take, by the history. */
const recordedAs = (history: History): Told => {
  const {product, record, silent} = history
  const {url, logUrl} = DEPLOYMENTS[product]
  const refusedFor = silent ? SILENCE : REFUSALS[history.refusal]
  switch (record) {
    case 'nothing': {
      return {told: 'recorded', naming: [url]}
    }
    case 'its status': {
      return {told: 'without status', naming: [url, refusedFor]}
    }
    case 'the deployment': {
      return {told: 'refused', naming: [logUrl, refusedFor]}
    }
    case 'the environment': {
      // Refused only from the second time on, so an answer in hand is enough.
      return isEnvironmentKnown(history)
        ? {told: 'recorded', naming: [url]}
        : {told: 'refused', naming: [logUrl, silent ? SILENCE : REFUSAL]}
    }
    case 'the data':
    case 'the payload':
    case 'the id': {
      return {told: 'refused', naming: [logUrl, NO_ID]}
    }
  }
}

/** Why nobody can say whether there is a deployment, if nobody can. */
const unknownFor = ({product, cloudflare}: History): string | undefined => {
  if (product === 'production') {
    return NOT_ASKED
  }
  const reasons = {
    answers: undefined,
    'gives no answer': NO_ANSWER,
    'answers nonsense': NONSENSE
  } as const
  return reasons[cloudflare]
}

const leftAt = (history: History, cut: keyof typeof CUTS): Left => {
  const {isUploaded, isReported} = CUTS[cut]
  const reason = isReported ? undefined : unknownFor(history)
  if (reason !== undefined) {
    return {isUploaded, told: 'unknown', naming: [reason]}
  }
  if (!isUploaded) {
    return {isUploaded, told: 'nothing', naming: []}
  }
  // Nothing about it can be relied on, so the warning owes no more than itself.
  if (history.tracked !== 'whole') {
    return {isUploaded, told: 'unknown', naming: []}
  }
  // A GitHub Deployment needs its environment, whatever else GitHub takes.
  if (history.environment === 'missing') {
    const {logUrl} = DEPLOYMENTS[history.product]
    return {isUploaded, told: 'refused', naming: [logUrl, NO_ENVIRONMENT]}
  }
  return {isUploaded, ...recordedAs(history)}
}

/** The reasons a check fails for without asking GitHub, so without waiting. */
const UNASKED = new Set([NO_MATCH, SEVERAL_MATCHES])

/** Why the checks fail, if they do: either's reason when both do. */
const failureOf = (history: History, target: Target): Target | undefined => {
  const naming = target.is === 'failure' ? target.naming : []
  if (history.environment === 'missing') {
    return {is: 'failure', naming: [NO_ENVIRONMENT, ...naming]}
  }
  return target.is === 'failure' ? target : undefined
}

/**
 * How a deploy step that ends by itself ends the run. A failure it reports is
 * its own account of what happened, so nothing is recorded. A crash or a
 * timeout is none, so what it left is owed as it is after a cancel.
 */
const ownEnding = (history: History): Pick<Expected, 'target' | 'left'> => {
  const {deploy, ends} = history
  if (deploy === 'fails') {
    return {target: {is: 'deploy failed'}, left: undefined}
  }
  return {
    target:
      deploy === 'crashes'
        ? {is: 'deploy stopped', tag: 'defect', naming: DEPLOY_CRASH}
        : {is: 'deploy stopped', tag: 'failure', naming: DEPLOY_TIMEOUT},
    left: leftAt(history, ends)
  }
}

/**
 * The run's target, and what it leaves when it is cut short. The checks run
 * beside the deploy step, so what counts is which ends first: a check that
 * fails, the cancel, or the deploy step.
 */
const endingOf = (history: History): Pick<Expected, 'target' | 'left'> => {
  const target = rowTarget(history)
  if (target.is === 'refused' || target.is === 'unsupported') {
    return {target, left: undefined}
  }
  const {cut, held} = history
  const failure = failureOf(history, target)
  const isUnasked =
    target.is === 'failure' && target.naming.some(reason => UNASKED.has(reason))
  if (failure && (held === 'no' || isUnasked)) {
    return {target: failure, left: leftAt(history, 'uploading')}
  }
  if (endsItself(history)) {
    return ownEnding(history)
  }
  const cancelled = {is: 'cancelled'} as const
  if (isMoment(cut)) {
    return {
      target: held === 'past the cut' ? cancelled : (failure ?? cancelled),
      left: leftAt(history, cut)
    }
  }
  if (cut === 'over' && held === 'past the cut') {
    return {target: cancelled, left: leftAt(history, 'over')}
  }
  return failure
    ? {target: failure, left: leftAt(history, 'over')}
    : {target, left: undefined}
}

/** Whether the cancel arrives once the deploy step is over. */
const isCancelledLate = ({cut}: History, target: Target) =>
  (cut === 'commenting' && target.is === 'pull request') ||
  (cut === 'recording' &&
    (target.is === 'pull request' || target.is === 'none'))

/** Whether GitHub never answers the comment of this run. */
const isUnheard = (history: History, target: Target) =>
  history.unheard &&
  history.cut === 'commenting' &&
  isCancelledLate(history, target)

const COMMENTS: Record<History['answer'], 'posted' | 'refused' | 'no id'> = {
  posted: 'posted',
  refused: 'refused',
  breaks: 'refused',
  offline: 'refused',
  'no data': 'no id',
  'no payload': 'no id',
  'no edge': 'no id',
  'no node': 'no id'
}

/** The reason a refused comment fails with, as GitHub or the network gives it. */
const refusalOf = ({answer, refusal: type}: History): string => {
  switch (answer) {
    case 'breaks': {
      return BREAKAGE
    }
    case 'offline': {
      return 'fetch failed'
    }
    default: {
      return REFUSALS[type]
    }
  }
}

/** The states a history entered, named once for the laws' histories. */
const reachOf = (
  history: History,
  {target, left, late}: Pick<Expected, 'target' | 'left' | 'late'>,
  outputFits: boolean
): ReadonlyArray<string> => {
  const {run: event, pulls, crowd, foreign, lookup, pullRequestNumber} = history
  const byBranch =
    event.kind === 'workflow_dispatch' &&
    event.refType === 'heads' &&
    pullRequestNumber === undefined
  const byEvent =
    event.kind === 'workflow_run' &&
    event.from === 'own' &&
    pullRequestNumber === undefined
  const commented = target.is === 'pull request'
  const isCancelled = target.is === 'cancelled'
  const stops = (deploy: History['deploy'], ends: History['ends']) =>
    target.is === 'deploy stopped' &&
    history.deploy === deploy &&
    history.ends === ends
  const isLateUnanswered = late?.naming.includes(SILENCE) === true
  const isUnanswered = left?.naming.includes(SILENCE) === true
  const isSlowed =
    history.slow === 'the environment'
      ? !isEnvironmentKnown(history)
      : history.slow !== 'nothing'
  const failsLate = target.is === 'failure' && left?.isUploaded === true
  const failsFor = (reason: string) =>
    target.is === 'failure' && target.naming.includes(reason)
  const states: Record<string, boolean> = {
    'a fork started a workflow_run':
      event.kind === 'workflow_run' && event.from === 'fork',
    "a fork's pull request":
      event.kind === 'pull_request' && event.from === 'fork',
    'a head whose repository is gone': 'from' in event && event.from === 'gone',
    'a head in the parent repository':
      'from' in event && event.from === 'parent',
    'a head in a fork with the same owner':
      'from' in event && event.from === 'sibling',
    'a fork with pr-number set':
      isForeignHead(history) && pullRequestNumber !== undefined,
    'an own pull request in a repository that is a fork':
      event.kind === 'pull_request' &&
      event.from === 'own' &&
      history.ownIsFork,
    'a dispatch whose branch only a fork heads':
      byBranch &&
      target.is === 'none' &&
      crowd > 0 &&
      !pulls.some(isOwnOpen(event.name)),
    'a dispatch with several of its own':
      byBranch && commented && pulls.filter(isOwnOpen(event.name)).length > 1,
    'a dispatch whose own is the last one listed':
      byBranch &&
      commented &&
      crowd === LISTED_MAX - 1 &&
      isOwnOpen(event.name)(pulls[0]!),
    'a dispatch whose own comes after the list ends':
      byBranch &&
      target.is === 'none' &&
      lookup === 'answers' &&
      crowd === LISTED_MAX &&
      pulls.some(isOwnOpen(event.name)),
    'a dispatch with many fork pull requests before its own':
      byBranch && commented && crowd > 90,
    'a dispatched tag named like a headed branch':
      event.kind === 'workflow_dispatch' &&
      event.refType === 'tags' &&
      pullRequestNumber === undefined &&
      pulls.some(isOwnOpen(event.name)),
    'a workflow_run that lists only a pull request in a fork':
      byEvent &&
      !pulls.some(pull => isOwnOpen(event.branch)(pull) && pull.current) &&
      foreign.some(entry => entry.current && entry.branch === event.branch),
    'a workflow_run that lists its own and one in a fork':
      byEvent &&
      commented &&
      foreign.some(entry => entry.current && entry.branch === event.branch),
    'a workflow_run with several of its own': failsFor(SEVERAL_MATCHES),
    'a push started a workflow_run with several of its own':
      byEvent && event.by === 'push' && failsFor(SEVERAL_MATCHES),
    'a push started a workflow_run whose pull request moved on':
      byEvent &&
      event.by === 'push' &&
      pulls.some(isOwnOpen(event.branch)) &&
      failsFor(NO_MATCH),
    'a dispatch started a workflow_run with none':
      byEvent && event.by === 'workflow_dispatch' && failsFor(NO_MATCH),
    'another event started a workflow_run with none':
      byEvent &&
      event.by !== 'push' &&
      event.by !== 'pull_request' &&
      failsFor(NO_MATCH),
    'a push started a workflow_run with none':
      byEvent &&
      event.by === 'push' &&
      target.is === 'none' &&
      lookup === 'answers' &&
      history.tip === 'the commit',
    'a pushed tag started a workflow_run':
      byEvent &&
      event.by === 'push' &&
      target.is === 'none' &&
      lookup === 'answers' &&
      history.tip === 'no branch',
    'a push started a workflow_run whose branch moved on':
      byEvent && failsFor(movedOn(event.branch)),
    'a push started a workflow_run, and the branch lookup is refused':
      byEvent &&
      event.by === 'push' &&
      !pulls.some(isOwnOpen(event.branch)) &&
      failsFor(REFUSAL),
    'a pull request started a workflow_run with none':
      byEvent && event.by === 'pull_request' && failsFor(NO_MATCH),
    'a closed pull request':
      event.kind === 'pull_request' &&
      event.action === 'closed' &&
      target.is === 'none',
    'pr-number names no pull request':
      pullRequestNumber !== undefined &&
      pullRequestNumber > pulls.length &&
      failsFor(notFound(pullRequestNumber)),
    'a refused lookup': failsFor(REFUSAL),
    'a GitHub Environment that does not exist': failsFor(NO_ENVIRONMENT),
    'a deploy step that fails': target.is === 'deploy failed',
    'a deploy step that fails before wrangler reports':
      target.is === 'deploy failed' && history.ends === 'created',
    'a crash before the upload ends':
      stops('crashes', 'uploading') && left?.told === 'nothing',
    'a crash before wrangler reports':
      stops('crashes', 'created') && left?.told === 'recorded',
    'a crash once wrangler has reported':
      stops('crashes', 'reported') && left?.told === 'recorded',
    'a timeout before the upload ends':
      stops('times out', 'uploading') && left?.told === 'nothing',
    'a timeout before wrangler reports':
      stops('times out', 'created') && left?.told === 'recorded',
    'a timeout once wrangler has reported':
      stops('times out', 'reported') && left?.told === 'recorded',
    'a crash and GitHub refuses the record':
      stops('crashes', 'reported') && left?.told === 'refused',
    'a timeout and Cloudflare gives no answer':
      stops('times out', 'created') &&
      left?.naming.includes(NO_ANSWER) === true,
    'production deployed, and wrangler had not reported it':
      left?.isUploaded === true && left.naming.includes(NOT_ASKED),
    'production stopped before the upload ends':
      left?.isUploaded === false && left.naming.includes(NOT_ASKED),
    'cancelled and the answer from Cloudflare is nonsense':
      isCancelled && left?.told === 'unknown' && left.naming.includes(NONSENSE),
    'a branch lookup answered without a commit':
      byEvent && event.by === 'push' && target.is === 'none' && isBare(history),
    'a lookup answered without pull requests':
      isBare(history) &&
      !isForeignHead(history) &&
      (byBranch ||
        (pullRequestNumber !== undefined && target.is === 'failure')),
    'a dispatch whose list has a null':
      byBranch && commented && history.nullEntry,
    'cancelled before the upload ends':
      isCancelled && history.cut === 'uploading' && left?.told === 'nothing',
    'cancelled, and wrangler reports while it is stopped':
      isCancelled && history.cut === 'stopping' && left?.told === 'recorded',
    'cancelled before wrangler reports':
      isCancelled && history.cut === 'created' && left?.told === 'recorded',
    'cancelled and Cloudflare gives no answer':
      isCancelled &&
      left?.told === 'unknown' &&
      left.naming.includes(NO_ANSWER),
    'cancelled once wrangler has reported':
      isCancelled && history.cut === 'reported' && left?.told === 'recorded',
    'cancelled before GitHub answers the checks':
      isCancelled &&
      history.held === 'past the cut' &&
      left?.told === 'recorded',
    'cancelled once the deploy step is over':
      isCancelled && history.cut === 'over',
    'cancelled and GitHub refuses the record':
      isCancelled &&
      history.record === 'the deployment' &&
      left?.told === 'refused',
    'cancelled and GitHub refuses the environment':
      isCancelled &&
      history.environment === 'exists' &&
      history.record === 'the environment' &&
      left?.told === 'refused',
    'cancelled and GitHub refuses the environment it already gave':
      isCancelled &&
      history.record === 'the environment' &&
      left?.told === 'recorded',
    'cancelled and GitHub gives the record no id':
      isCancelled && left?.told === 'refused' && left.naming.includes(NO_ID),
    'cancelled and GitHub refuses the status':
      isCancelled && left?.told === 'without status',
    'cancelled and GitHub never answers the record':
      isCancelled && history.record === 'the deployment' && isUnanswered,
    'cancelled and GitHub never answers the status':
      isCancelled && history.record === 'its status' && isUnanswered,
    'cancelled and GitHub never answers for the environment':
      isCancelled && history.record === 'the environment' && isUnanswered,
    'cancelled and GitHub is slow, then never answers':
      isCancelled &&
      history.record === 'its status' &&
      isUnanswered &&
      isSlowed &&
      history.slow !== history.record,
    'cancelled and GitHub is slow to record':
      isCancelled && left?.told === 'recorded' && isSlowed,
    'a check that fails and GitHub never answers the record':
      target.is === 'failure' && isUnanswered,
    'a check that fails once Cloudflare has the deployment':
      failsLate && history.cut !== 'over' && left.told === 'recorded',
    'a lookup that fails after GitHub gave the environment':
      failsLate &&
      history.record === 'the environment' &&
      left.told === 'recorded',
    'a lookup that fails before GitHub gives the environment':
      failsLate &&
      history.environment === 'exists' &&
      history.record === 'the environment' &&
      left.told === 'refused',
    'a check that fails once the deploy step is over':
      failsLate && history.cut === 'over' && left.told === 'recorded',
    'a missing environment once Cloudflare has the deployment':
      failsLate && history.environment === 'missing',
    'a check that fails and Cloudflare gives no answer':
      target.is === 'failure' && left?.naming.includes(NO_ANSWER) === true,
    'cut short with a deployment that can not be recorded':
      left?.isUploaded === true &&
      left.told === 'unknown' &&
      history.tracked !== 'whole',
    'checks answered once the deploy step is over':
      history.held !== 'no' && left === undefined && commented,
    'cancelled while the comment is sent':
      history.cut === 'commenting' && isCancelledLate(history, target),
    'cancelled while the deployment is recorded':
      history.cut === 'recording' && late?.told === 'recorded',
    'cancelled late and GitHub never answers the comment':
      isUnheard(history, target) && late?.told === 'recorded',
    'cancelled late and GitHub never answers the comment or the record':
      isUnheard(history, target) && isLateUnanswered,
    'cancelled late and GitHub is slow with the comment':
      history.cut === 'commenting' &&
      late !== undefined &&
      !history.unheard &&
      history.slow === 'the comment',
    'cancelled late and GitHub is slow to record':
      late?.told === 'recorded' &&
      (history.slow === 'the deployment' || history.slow === 'its status'),
    'cancelled late and GitHub never answers the record':
      history.record === 'the deployment' && isLateUnanswered,
    'cancelled late and GitHub never answers the status':
      history.record === 'its status' && isLateUnanswered,
    'cancelled late and GitHub refuses the record':
      history.record === 'the deployment' &&
      late !== undefined &&
      !isLateUnanswered,
    'cancelled late and GitHub refuses the status':
      late?.told === 'without status' && !isLateUnanswered,
    'cancelled late and GitHub gives the record no id':
      late?.naming.includes(NO_ID) === true,
    'an unsupported event': target.is === 'unsupported',
    'a comment with output that just fits':
      commented &&
      outputFits &&
      history.commentOutput &&
      history.output.size === 'long',
    'a comment with output that is cut':
      commented && !outputFits && history.commentOutput,
    'a comment without its output': commented && !history.commentOutput,
    'a refused comment':
      commented &&
      !isUnheard(history, target) &&
      COMMENTS[history.answer] === 'refused',
    'a comment refused for a missing permission':
      commented &&
      history.answer === 'refused' &&
      history.refusal === 'FORBIDDEN',
    'a comment posted without an id':
      commented && COMMENTS[history.answer] === 'no id'
  }
  return Object.keys(states).filter(state => states[state])
}

const model = (history: History): Expected => {
  const {target, left} = endingOf(history)
  const late = isCancelledLate(history, target)
    ? recordedAs(history)
    : undefined
  const ending = {target, left, late}
  const isSilent = isUnheard(history, target)
  const output = outputOf(history)
  const outputFits =
    beforeBlock(history).length + blockLength(output) <= COMMENT_LIMIT
  return {
    ...ending,
    details: detailLines(history),
    output: history.commentOutput ? output : undefined,
    comment:
      target.is === 'pull request'
        ? COMMENTS[isSilent ? 'refused' : history.answer]
        : undefined,
    refusal: isSilent ? SILENCE : refusalOf(history),
    reach: reachOf(history, ending, outputFits)
  }
}

// --- Driver ------------------------------------------------------------------

/**
 * GitHub's schema, cut to what a deploy may ask. `isCrossRepository` and the
 * rest exist so production is free to choose how it tells a fork's from its
 * own; a query for anything else fails, as GitHub's would.
 */
const SCHEMA = buildSchema(`
  scalar URI
  enum PullRequestState { OPEN CLOSED MERGED }
  enum DeploymentStatusState {
    ERROR FAILURE INACTIVE IN_PROGRESS PENDING QUEUED SUCCESS
  }
  type Query { repository(owner: String!, name: String!): Repository }
  type Repository {
    id: ID!
    environment(name: String!): Environment
    ref(qualifiedName: String!): Ref
    pullRequest(number: Int!): PullRequest
    pullRequests(
      first: Int, after: String, states: [PullRequestState!], headRefName: String
    ): PullRequestConnection!
  }
  type Environment { id: ID! name: String! }
  type Ref { id: ID! name: String! target: GitObject }
  type GitObject { id: ID! oid: String! }
  type PageInfo { hasNextPage: Boolean! endCursor: String }
  type PullRequestConnection {
    nodes: [PullRequest] totalCount: Int! pageInfo: PageInfo!
  }
  type PullRequest {
    id: ID! number: Int! state: PullRequestState! headRefName: String!
    headRefOid: String! isCrossRepository: Boolean! headRepository: Repository
  }
  type Mutation {
    addComment(input: AddCommentInput!): AddCommentPayload
    createDeployment(input: CreateDeploymentInput!): CreateDeploymentPayload
    createDeploymentStatus(
      input: CreateDeploymentStatusInput!
    ): CreateDeploymentStatusPayload
  }
  input AddCommentInput { subjectId: ID! body: String! }
  type AddCommentPayload { commentEdge: IssueCommentEdge }
  type IssueCommentEdge { node: IssueComment }
  type IssueComment { id: ID! }
  input CreateDeploymentInput {
    repositoryId: ID! refId: ID! environment: String description: String
    payload: String autoMerge: Boolean requiredContexts: [String!]
  }
  type CreateDeploymentPayload { deployment: Deployment }
  type Deployment { id: ID! }
  input CreateDeploymentStatusInput {
    deploymentId: ID! environment: String environmentUrl: String
    logUrl: String state: DeploymentStatusState! autoInactive: Boolean
  }
  type CreateDeploymentStatusPayload { clientMutationId: String }
`)

/** An error with the `type` GitHub puts beside a GraphQL error's `message`. */
const refusal = (type: string, message: string) =>
  new GraphQLError(message, {extensions: {type}})

class ConnectionBroken extends Error {}

/** The input of a GitHub Deployment, as the deploy sends it. */
type DeploymentInput = {
  environment: string
  refId: string
  payload?: string
  description?: string
  autoMerge?: boolean
  requiredContexts?: ReadonlyArray<string>
}

type Sent = {
  comments: Array<{subject: string; body: string}>
  records: Array<DeploymentInput>
  statuses: Array<{
    deploymentId: string
    state: string
    environment: string
    environmentUrl: string
    logUrl: string
  }>
  /** Requests GitHub is answering, without those it holds. */
  inFlight: number
  environmentCount: number
  /** Whether GitHub answers at once, or holds what it is asked. */
  isAnswering: boolean
  /** Whether the history's cut has come. */
  isCut: boolean
  /** The requests GitHub holds, each called to answer it. */
  holding: Array<{check: History['answersFirst']; answer: () => void}>
  /** Cancels the run, as the runner's signal does. */
  cancel: () => void
  /** The run's clock. */
  clock: TestClock.TestClock
  /** Whether the run has ended. */
  isOver: boolean
  /** Ends a run that hasn't, as the runner does when its time is up. */
  kill: () => void
}

const COMMENT_ID = 'IC_posted'

/** A pull request as GitHub returns it. */
const pullNode = (number: number, pull: Pull) => ({
  id: number > EVENT_PULL_NUMBER ? `PR_crowd_${number}` : pullId(number),
  number,
  state: pull.open ? 'OPEN' : 'CLOSED',
  headRefName: pull.branch,
  headRefOid: pull.current ? HEAD_SHA : MOVED_SHA,
  isCrossRepository: pull.from === 'fork',
  headRepository: {id: pull.from === 'fork' ? 'R_fork' : 'R_own'}
})

/** The pull requests GitHub holds, in the order it lists them. */
const pullNodes = (history: History) => {
  const {run: event, pulls, crowd} = history
  const name = 'name' in event ? event.name : 'main'
  return [
    ...Array.from({length: crowd}, (_item, index) =>
      pullNode(1001 + index, {
        branch: name,
        from: 'fork',
        open: true,
        current: false
      })
    ),
    ...pulls.map((pull, index) => pullNode(index + 1, pull))
  ]
}

/** What a lookup of pull requests gives before any are read, by `lookup`. */
const answerLookup = ({lookup}: History) => {
  if (lookup === 'breaks') {
    throw new ConnectionBroken()
  }
  if (lookup === 'refuses') {
    throw refusal('RATE_LIMITED', REFUSAL)
  }
}

/**
 * The ref GitHub finds. A short name finds a branch or a tag; `refs/heads/`
 * finds only a branch.
 */
const answerRef = (history: History, qualifiedName: string) => {
  const {run: event, tip, lookup} = history
  const isBranchLookup =
    event.kind === 'workflow_run' && qualifiedName.startsWith('refs/heads/')
  if (isBranchLookup) {
    answerLookup(history)
    if (lookup === 'refuses twice') {
      throw refusal('RATE_LIMITED', REFUSAL)
    }
    if (lookup === 'has no nodes') {
      return {id: 'REF_1', name: qualifiedName, target: undefined}
    }
    if (
      lookup !== 'answers' ||
      tip === 'no branch' ||
      qualifiedName !== `refs/heads/${event.branch}`
    ) {
      return
    }
  }
  const oid = tip === 'a newer commit' ? MOVED_SHA : HEAD_SHA
  return {id: 'REF_1', name: qualifiedName, target: {id: 'C_1', oid}}
}

/** Whether a query asks for pull requests, or for a branch on its own. */
const isLookup = (query: string) =>
  /\bpullRequests?\(/u.test(query) ||
  (/\bref\(/u.test(query) && !/\benvironment\(/u.test(query))

/**
 * What is left of a request's `data`. The fields are nullable in GitHub's
 * schema, all the way up, so an answer may stop at any of them.
 */
const dataLeft = (
  {lookup, answer, record}: History,
  query: string,
  data: unknown,
  isEarly: boolean
): unknown => {
  if (query.includes('addComment')) {
    return answer === 'no data' ? undefined : data
  }
  if (/\bcreateDeployment\(/u.test(query) && record === 'the data' && isEarly) {
    return
  }
  if (!isLookup(query)) {
    return data
  }
  if (lookup === 'has no data') {
    return
  }
  return lookup === 'has no repository' ? {repository: undefined} : data
}

/** When a run starts, by its clock: long after 0, as any does. */
const STARTED_AT = Date.UTC(2026, 11, 22)

/** How long a slow answer takes. */
const SLOW_MILLISECONDS = 2000

/**
 * What a record may take of the 10 seconds a cancelled job has (GitHub Docs,
 * "Workflow cancellation": 7500 ms, then 2500 ms): wrangler may have had 2 of
 * them to stop, and Cloudflare 4 to say what it has.
 */
const RECORD_MILLISECONDS = 10_000 - 2000 - 4000

/** A run cancelled once its deploy step is over has all of them. */
const LATE_MILLISECONDS = 10_000

/** How far the clock moves at a time while GitHub is silent. */
const SILENT_MILLISECONDS = 100

const TURN_COUNT_MAX = 1000

const turn = () =>
  new Promise<void>(resolve => {
    setImmediate(resolve)
  })

/** Lets time pass, once whoever sent a request is waiting for its answer. */
const passTime = async ({clock}: Sent, milliseconds: number) => {
  await turn()
  await Effect.runPromise(clock.adjust(Duration.millis(milliseconds)))
}

/**
 * Never answers. The run has until just before the runner's time is up to give
 * up on that; one still going a thousand turns later never will.
 */
const neverAnswer = async (
  sent: Sent,
  limit: number,
  signal: AbortSignal | undefined
): Promise<never> => {
  sent.inFlight -= 1
  const isWaiting = () => !sent.isOver && signal?.aborted !== true
  const endsAt = STARTED_AT + limit - 1
  for (
    let now = sent.clock.currentTimeMillisUnsafe();
    now < endsAt && isWaiting();
    now = sent.clock.currentTimeMillisUnsafe()
  ) {
    await passTime(sent, Math.min(SILENT_MILLISECONDS, endsAt - now))
    await turn()
  }
  for (let index = 0; index < TURN_COUNT_MAX && isWaiting(); index++) {
    await turn()
  }
  if (isWaiting()) {
    sent.kill()
  }
  return new Promise<never>(() => {})
}

/** Whether the run ends early, or is cancelled before it is done. */
const isEndedEarly = (history: History) => {
  const {target, left} = endingOf(history)
  return left !== undefined || isCancelledLate(history, target)
}

const resolvers = (
  history: History,
  sent: Sent,
  signal: AbortSignal | undefined
) => {
  const nodes = pullNodes(history)
  const {target, left} = endingOf(history)
  // GitHub takes every record of a run that nothing ends early, and at once.
  const isEarly = isEndedEarly(history)
  const limit = left ? RECORD_MILLISECONDS : LATE_MILLISECONDS
  const refused = isEarly ? history.record : 'nothing'
  const takeTime = async (part: History['slow']) => {
    if (isEarly && history.slow === part) {
      await passTime(sent, SLOW_MILLISECONDS)
    }
  }
  const refuse = (type: string, message: string): Promise<never> => {
    if (history.silent) {
      return neverAnswer(sent, limit, signal)
    }
    throw refusal(type, message)
  }
  return {
    repository: ({owner, name}: {owner: string; name: string}) => {
      if (`${owner}/${name}` !== 'o/r') {
        throw refusal('NOT_FOUND', `no repository ${owner}/${name}`)
      }
      return {
        id: 'R_own',
        environment: async ({name: wanted}: {name: string}) => {
          // The check's own answer came first, or is still held.
          const isForRecord = sent.environmentCount > 1
          if (isForRecord) {
            await takeTime('the environment')
          }
          if (history.environment === 'missing' || wanted !== 'preview') {
            throw refusal('NOT_FOUND', `no environment ${wanted}`)
          }
          if (refused === 'the environment' && isForRecord) {
            return refuse('RATE_LIMITED', REFUSAL)
          }
          return {id: 'EN_1', name: wanted}
        },
        ref: ({qualifiedName}: {qualifiedName: string}) =>
          answerRef(history, qualifiedName),
        pullRequest: ({number}: {number: number}) => {
          answerLookup(history)
          if (history.lookup === 'is empty' || isBare(history)) {
            return
          }
          const found = nodes.find(node => node.number === number)
          if (!found || history.lookup === 'refuses twice') {
            throw refusal(
              'NOT_FOUND',
              `Could not resolve to a PullRequest with the number of ${number}.`
            )
          }
          return found
        },
        pullRequests: ({
          first = 0,
          states,
          headRefName
        }: {
          first?: number
          states?: ReadonlyArray<string>
          headRefName?: string
        }) => {
          answerLookup(history)
          if (history.lookup === 'refuses twice') {
            throw refusal('RATE_LIMITED', REFUSAL)
          }
          if (first < 1 || first > 100) {
            throw refusal('EXCESSIVE_PAGINATION', 'first must be 1 to 100')
          }
          const listed =
            history.lookup === 'is empty'
              ? []
              : nodes.filter(
                  node =>
                    (states?.includes(node.state) ?? true) &&
                    (headRefName ?? node.headRefName) === node.headRefName
                )
          return {
            nodes: isBare(history)
              ? undefined
              : [...(history.nullEntry ? [undefined] : []), ...listed].slice(
                  0,
                  first
                ),
            totalCount: listed.length,
            pageInfo: {hasNextPage: listed.length > first, endCursor: 'end'}
          }
        }
      }
    },
    addComment: async ({input}: {input: {subjectId: string; body: string}}) => {
      sent.comments.push({subject: input.subjectId, body: input.body})
      if (history.cut === 'commenting') {
        sent.cancel()
        if (isUnheard(history, target)) {
          return neverAnswer(sent, limit, signal)
        }
        await takeTime('the comment')
      }
      switch (history.answer) {
        case 'breaks':
        case 'offline': {
          throw new ConnectionBroken()
        }
        case 'refused': {
          throw refusal(history.refusal, REFUSALS[history.refusal])
        }
        case 'no data':
        case 'no payload': {
          return
        }
        case 'no edge': {
          return {}
        }
        case 'no node': {
          return {commentEdge: {}}
        }
        case 'posted': {
          if (input.body.length > COMMENT_LIMIT) {
            throw refusal(
              'UNPROCESSABLE',
              `Body is too long (maximum is ${COMMENT_LIMIT} characters)`
            )
          }
          return {commentEdge: {node: {id: COMMENT_ID}}}
        }
      }
    },
    createDeployment: async ({input}: {input: DeploymentInput}) => {
      if (history.cut === 'recording') {
        sent.cancel()
      }
      await takeTime('the deployment')
      if (refused === 'the deployment') {
        return refuse(history.refusal, REFUSALS[history.refusal])
      }
      // By default GitHub merges the default branch into the ref, and wants
      // every check to have passed. This run's own never has by now.
      if (input.autoMerge !== false || input.requiredContexts?.length !== 0) {
        throw refusal('UNPROCESSABLE', 'Conflict: Commit status checks failed')
      }
      if (refused === 'the data' || refused === 'the payload') {
        return
      }
      if (refused === 'the id') {
        return {deployment: undefined}
      }
      sent.records.push(input)
      return {deployment: {id: 'DE_1'}}
    },
    createDeploymentStatus: async ({
      input
    }: {
      input: Sent['statuses'][number]
    }) => {
      await takeTime('its status')
      if (refused === 'its status') {
        return refuse(history.refusal, REFUSALS[history.refusal])
      }
      sent.statuses.push(input)
      return {clientMutationId: 'status'}
    }
  }
}

type CheckedQuery =
  | {document: DocumentNode}
  | {errors: ReadonlyArray<GraphQLError>}

/** Parses and validates a query as GitHub would. */
const checkQuery = (query: string): CheckedQuery => {
  try {
    const document = parse(query)
    const errors = validate(SCHEMA, document)
    return errors.length > 0 ? {errors} : {document}
  } catch (error) {
    if (error instanceof GraphQLError) {
      return {errors: [error]}
    }
    throw error
  }
}

/** By query text: a deploy sends the same few, and checking is the slow part. */
const checkedQueries = new Map<string, CheckedQuery>()

const checkedQuery = (query: string): CheckedQuery => {
  const checked = checkedQueries.get(query) ?? checkQuery(query)
  checkedQueries.set(query, checked)
  return checked
}

const isEnvironmentCheck = (query: string) => /\benvironment\(/u.test(query)

/** Answers one GraphQL request as GitHub would, by the history. */
const gitHubFetch =
  (history: History, sent: Sent) =>
  async (
    _url: unknown,
    init?: {body?: unknown; signal?: AbortSignal}
  ): Promise<Response> => {
    const {query, variables} = JSON.parse(String(init?.body)) as {
      query: string
      variables: Record<string, unknown>
    }
    sent.environmentCount += isEnvironmentCheck(query) ? 1 : 0
    // Only the checks are held: the environment is asked again for a record.
    const isCheck =
      isLookup(query) ||
      (isEnvironmentCheck(query) && sent.environmentCount === 1)
    if (!sent.isAnswering && isCheck) {
      await new Promise<void>(resolve => {
        sent.holding.push({
          check: isLookup(query) ? 'the lookup' : 'the environment',
          answer: resolve
        })
      })
      init?.signal?.throwIfAborted()
    }
    sent.inFlight += 1
    try {
      const checked = checkedQuery(query)
      const {data, errors} =
        'errors' in checked
          ? {data: undefined, errors: checked.errors}
          : await execute({
              schema: SCHEMA,
              document: checked.document,
              rootValue: resolvers(history, sent, init?.signal),
              variableValues: variables
            })
      if (
        errors?.some(error => error.originalError instanceof ConnectionBroken)
      ) {
        if (history.answer === 'offline' && query.includes('addComment')) {
          throw new TypeError('fetch failed')
        }
        return new Response('<html>', {status: 502, statusText: 'Bad Gateway'})
      }
      const reasons = (errors ?? []).map(({message, path: at, extensions}) => ({
        type: extensions['type'],
        path: at,
        message
      }))
      // A lookup that fails for two reasons, only one of them "not found".
      if (
        history.lookup === 'refuses twice' &&
        isLookup(query) &&
        reasons.some(({type}) => type === 'NOT_FOUND')
      ) {
        reasons.push({type: 'RATE_LIMITED', path: undefined, message: REFUSAL})
      }
      return Response.json({
        data: dataLeft(history, query, data, isEndedEarly(history)),
        ...(reasons.length > 0 && {errors: reasons})
      })
    } finally {
      sent.inFlight -= 1
    }
  }

const directory = mkdtempSync(path.join(tmpdir(), 'deploy-oracle-'))
afterAll(() => {
  rmSync(directory, {recursive: true, force: true})
})
const EVENT_FILE = path.join(directory, 'event.json')

/** The JSON `null` GitHub sends, which the code must read. */
const WIRE_NULL = JSON.parse('null') as null

const OWN_ID = 1
const FORK_ID = 2
const PARENT_ID = 3
const SIBLING_ID = 4

/** A head's repository as a webhook writes it: `null` once it is deleted. */
const headRepository = (head: Head, ownIsFork: boolean) => {
  switch (head) {
    case 'own': {
      return {id: OWN_ID, node_id: 'R_own', full_name: 'o/r', fork: ownIsFork}
    }
    case 'fork': {
      return {
        id: FORK_ID,
        node_id: 'R_fork',
        full_name: 'stranger/r',
        fork: true
      }
    }
    case 'parent': {
      return {
        id: PARENT_ID,
        node_id: 'R_parent',
        full_name: 'upstream/r',
        fork: false
      }
    }
    case 'sibling': {
      return {
        id: SIBLING_ID,
        node_id: 'R_sibling',
        full_name: 'o/r-fork',
        fork: true
      }
    }
    case 'gone': {
      return WIRE_NULL
    }
  }
}

/** An entry of a `workflow_run`'s `pull_requests`, from this repository's branch. */
const listedPull = (
  number: number,
  {branch: ref, current}: {branch: string; current: boolean},
  baseId: number
) => ({
  number,
  head: {
    ref,
    sha: current ? HEAD_SHA : MOVED_SHA,
    repo: {id: OWN_ID, url: 'https://api.github.com/repos/o/r', name: 'r'}
  },
  base: {
    ref: 'main',
    sha: TIP_SHA,
    repo: {
      id: baseId,
      url: `https://api.github.com/repos/${baseId === OWN_ID ? 'o' : 'stranger'}/r`,
      name: 'r'
    }
  }
})

/** Whether this repository is a fork: one with a parent always is. */
const ownIsFork = ({run: event, ownIsFork: isFork}: History) =>
  isFork || ('from' in event && event.from === 'parent')

/** The event file GitHub writes for the run, and the variables beside it. */
const eventOf = (history: History) => {
  const {run: event, pulls, foreign, nullEntry} = history
  switch (event.kind) {
    case 'pull_request': {
      return {
        refName: `${EVENT_PULL_NUMBER}/merge`,
        payload: {
          action: event.action,
          pull_request: {
            node_id: pullId(EVENT_PULL_NUMBER),
            number: EVENT_PULL_NUMBER,
            head: {
              ref: 'dev',
              sha: HEAD_SHA,
              repo: headRepository(event.from, ownIsFork(history))
            }
          }
        }
      }
    }
    case 'workflow_run': {
      return {
        refName: 'main',
        payload: {
          action: 'completed',
          workflow_run: {
            event: event.by,
            head_branch: event.branch,
            head_sha: HEAD_SHA,
            head_repository: headRepository(event.from, ownIsFork(history)),
            pull_requests: [
              ...(nullEntry ? [WIRE_NULL] : []),
              ...foreign.map(entry => listedPull(entry.number, entry, FORK_ID)),
              ...pulls.flatMap((pull, index) =>
                pull.open && pull.from === 'own'
                  ? [listedPull(index + 1, pull, OWN_ID)]
                  : []
              )
            ]
          }
        }
      }
    }
    case 'workflow_dispatch': {
      return {
        refName: event.name,
        payload: {ref: `refs/${event.refType}/${event.name}`}
      }
    }
    case 'push': {
      return {
        refName: event.name,
        payload: {ref: `refs/heads/${event.name}`}
      }
    }
    default: {
      return {
        refName: event.name,
        payload: {ref: event.name, ref_type: 'branch'}
      }
    }
  }
}

const stage = (history: History) => {
  const {refName, payload} = eventOf(history)
  writeFileSync(
    EVENT_FILE,
    JSON.stringify({
      ...payload,
      repository: headRepository('own', ownIsFork(history))
    })
  )
  vi.stubEnv('GITHUB_EVENT_NAME', history.run.kind)
  vi.stubEnv('GITHUB_EVENT_PATH', EVENT_FILE)
  vi.stubEnv('GITHUB_REPOSITORY', 'o/r')
  vi.stubEnv('GITHUB_REF_NAME', refName)
  const runnerShas: Partial<Record<Run['kind'], string>> = {
    workflow_run: TIP_SHA,
    pull_request: MERGE_SHA
  }
  vi.stubEnv('GITHUB_SHA', runnerShas[history.run.kind] ?? HEAD_SHA)
}

/** Turns with nothing in flight after which GitHub has nothing left to answer. */
const QUIET_TURNS = 5

/** `running` once the run is over is an upload that nobody stopped. */
type Upload = 'not started' | 'running' | 'stopped' | 'finished' | 'failed'

/** Resolves once GitHub has nothing left to answer, or at the abort. */
const answered = async (sent: Sent, signal: AbortSignal) => {
  let quietTurns = 0
  for (
    let index = 0;
    index < TURN_COUNT_MAX && quietTurns < QUIET_TURNS && !signal.aborted;
    index++
  ) {
    await turn()
    quietTurns = sent.inFlight === 0 ? quietTurns + 1 : 0
  }
}

/**
 * GitHub answers what it holds, one check at a time, and from now on at once.
 */
const release = async (
  {answersFirst}: History,
  sent: Sent,
  signal: AbortSignal
) => {
  sent.isAnswering = true
  const held = sent.holding.splice(0)
  const isFirst = ({check}: (typeof held)[number]) => check === answersFirst
  for (const {answer} of [
    ...held.filter(request => isFirst(request)),
    ...held.filter(request => !isFirst(request))
  ]) {
    answer()
    await answered(sent, signal)
  }
}

/** Cuts the run short: with a check's failure, if one was held, or a cancel. */
const cutShort = async (history: History, sent: Sent, signal: AbortSignal) => {
  sent.isCut = true
  if (history.held === 'until the cut') {
    await release(history, sent, signal)
  }
  sent.isAnswering = true
  if (!signal.aborted) {
    sent.cancel()
  }
}

const endsItselfAt = (history: History, moment: History['ends']) =>
  endsItself(history) && history.ends === moment

/** An upload that lasts until every request GitHub doesn't hold is answered. */
const uploading = (history: History, sent: Sent, upload: {state: Upload}) =>
  Effect.promise(async signal => {
    upload.state = 'running'
    const stopped = new Promise<void>(resolve => {
      signal.addEventListener('abort', () => {
        upload.state = 'stopped'
        resolve()
      })
    })
    await answered(sent, signal)
    const isCutHere = history.cut === 'uploading' || history.cut === 'stopping'
    if (isCutHere && !signal.aborted) {
      await cutShort(history, sent, signal)
      await stopped
    }
    if (endsItselfAt(history, 'uploading') && !signal.aborted) {
      upload.state = 'failed'
    } else if (!signal.aborted) {
      upload.state = 'finished'
    }
  })

type Lookup = Effect.Effect<Deployment | undefined, ConnectionBroken>

/** The deployment as the deploy step tells of it. */
const trackedOf = ({product, tracked}: History): Deployment =>
  tracked === 'whole'
    ? DEPLOYMENTS[product]
    : MALFORMED[tracked](DEPLOYMENTS[product])

/** What Cloudflare answers when asked for the deployment before a report. */
const lookupOf = (history: History, upload: {state: Upload}): Lookup =>
  Effect.suspend(() => {
    if (history.product === 'production') {
      // oxlint-disable-next-line effecttsgo/global-error-in-effect-failure
      return Effect.fail(new ConnectionBroken(NOT_ASKED))
    }
    if (history.cloudflare === 'gives no answer') {
      // oxlint-disable-next-line effecttsgo/global-error-in-effect-failure
      return Effect.fail(new ConnectionBroken(NO_ANSWER))
    }
    if (history.cloudflare === 'answers nonsense') {
      return Effect.die(new Error(NONSENSE))
    }
    return Effect.succeed(
      upload.state === 'finished' ? trackedOf(history) : undefined
    )
  })

/** Cuts the run short from inside the deploy step, which then never ends. */
const cutHere = (history: History, sent: Sent) =>
  Effect.promise(signal => cutShort(history, sent, signal)).pipe(
    Effect.andThen(Effect.never)
  )

/** What happens a few turns after the deploy step has ended. */
const afterwards = async (history: History, sent: Sent) => {
  for (let index = 0; index < QUIET_TURNS; index++) {
    await turn()
  }
  if (history.cut === 'over' && history.held === 'past the cut') {
    sent.isAnswering = true
    sent.cancel()
  } else {
    // The deploy step is over, so nothing aborts it.
    await release(history, sent, new AbortController().signal)
  }
}

type DeployResult = {deployment: Deployment; wranglerOutput: string}

type RunWrangler = typeof runWranglerOriginal

/**
 * The real `runWrangler` at its time limit, so what it fails with is what
 * production fails with. The process never ends by itself, so the clock, a real
 * one here, decides nothing.
 */
const timeOut = (
  runWrangler: RunWrangler,
  limit: typeof WranglerTimeout,
  {clock}: Sent
) =>
  Effect.suspend(() => {
    vi.mocked(execFileAsync).mockImplementationOnce(
      (_file, _arguments, {signal}) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted', 'AbortError'))
          })
        })
    )
    return clock.withLive(
      runWrangler(
        ['deploy'],
        {
          wranglerVersion: '4',
          apiToken: Redacted.make('token'),
          accountId: 'acc',
          workingDirectory: ''
        },
        {decode: () => Option.none<never>(), onEntry: () => {}}
      ).pipe(Effect.provideService(limit, Duration.millis(1)))
    )
  })

/** The deploy step ends by itself, short of a success. */
const endByItself = (
  {deploy}: History,
  sent: Sent,
  wrangler: Loaded['wrangler']
): Effect.Effect<never, Error | string> => {
  if (deploy === 'crashes') {
    return Effect.die(new Error(DEPLOY_CRASH))
  }
  return deploy === 'times out'
    ? timeOut(wrangler.runWrangler, wrangler.WranglerTimeout, sent).pipe(
        Effect.andThen(Effect.never)
      )
    : Effect.fail(DEPLOY_FAILURE)
}

/**
 * The deploy step: an upload that reports its deployment, waits for its build,
 * and then succeeds, or ends by itself on the way, by the history. One stopped
 * too late to matter reports its deployment while it is being stopped, as
 * wrangler can.
 */
const deployStep = (
  history: History,
  sent: Sent,
  upload: {state: Upload},
  {TrackDeployment: tracking, wrangler}: Loaded
) =>
  tracking.pipe(
    Effect.tap(track =>
      Effect.sync(() => {
        track(lookupOf(history, upload))
      })
    ),
    Effect.tap(track =>
      uploading(history, sent, upload).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            await turn()
            // Only at the cut: a check that failed earlier stopped it in time.
            if (history.cut === 'stopping' && sent.isCut) {
              upload.state = 'finished'
              track(Effect.succeed(trackedOf(history)))
            }
          })
        )
      )
    ),
    Effect.flatMap((track): Effect.Effect<DeployResult, Error | string> => {
      if (endsItselfAt(history, 'uploading')) {
        return endByItself(history, sent, wrangler)
      }
      if (history.cut === 'created') {
        return cutHere(history, sent)
      }
      if (endsItselfAt(history, 'created')) {
        return endByItself(history, sent, wrangler)
      }
      track(Effect.succeed(trackedOf(history)))
      if (history.cut === 'reported') {
        return cutHere(history, sent)
      }
      if (endsItselfAt(history, 'reported')) {
        return endByItself(history, sent, wrangler)
      }
      void afterwards(history, sent)
      return Effect.succeed({
        deployment: DEPLOYMENTS[history.product],
        wranglerOutput: outputOf(history)
      })
    })
  )

type Outcome = {ok: true} | {ok: false; tag: string; message: string}

const outcomeOf = (exit: Exit.Exit<unknown, unknown>): Outcome => {
  if (Exit.isSuccess(exit)) {
    return {ok: true}
  }
  const failure = exit.cause.reasons.find(Cause.isFailReason)
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return {ok: false, tag: 'cancelled', message: ''}
  }
  return failure
    ? {ok: false, tag: 'failure', message: errorMessage(failure.error)}
    : {ok: false, tag: 'defect', message: Cause.pretty(exit.cause)}
}

const logged = (log: typeof info | typeof notice) =>
  vi.mocked(log).mock.calls.map(([message]) => String(message))

/** A status in one line: its state, and everything it links to. */
const statusText = ({
  deploymentId,
  state,
  environment,
  environmentUrl,
  logUrl
}: Sent['statuses'][number]) =>
  `${state} of ${deploymentId} in ${environment} at ${environmentUrl}, log ${logUrl}`

/** The status a deployment owes. */
const statusOwed = (state: 'SUCCESS' | 'ERROR', {url, logUrl}: Deployment) =>
  `${state} of DE_1 in preview at ${url}, log ${logUrl}`

/** The description a deployment owes, as `create.test.ts` shows it. */
const descriptionOwed = ({product, id}: Deployment) =>
  `${product} Deployment: ${id}`

/** The record a deployment owes, in the form of `recordOf`. */
const recordOwed = (
  deployment: Deployment,
  {comment, status}: {comment: string; status: string}
) => ({
  cloudflare: deployment.cloudflare,
  comment,
  description: descriptionOwed(deployment),
  environment: 'preview',
  refId: 'REF_1',
  url: deployment.url,
  status
})

/** What a GitHub Deployment and its status say, in one value. */
const recordOf = ({records, statuses}: Sent) =>
  records.map(({environment, refId, description, payload}, index) => {
    const {cloudflare, commentId, url} = JSON.parse(payload ?? '{}') as {
      cloudflare?: unknown
      commentId?: string
      url?: string
    }
    const status = statuses[index]
    return {
      cloudflare,
      comment: commentId ?? 'no comment',
      description: description ?? 'no description',
      environment,
      refId,
      url: url ?? 'no url',
      status: status ? statusText(status) : 'no status'
    }
  })

type Loaded = {
  runDeploy: typeof runDeployOriginal
  CommonLayer: typeof CommonLayerOriginal
  TrackDeployment: typeof TrackDeploymentOriginal
  wrangler: {runWrangler: RunWrangler; WranglerTimeout: typeof WranglerTimeout}
}

/** Loaded per history, so a module that fails to load is observed. */
const loadDeploy = async (): Promise<Loaded | {error: string}> => {
  try {
    const {runDeploy} = await import('@/common/deploy.js')
    const {CommonLayer} = await import('@/common/layer.js')
    const {TrackDeployment} = await import('@/common/deployment.js')
    const wrangler = await import('@/common/cloudflare/wrangler.js')
    return {runDeploy, CommonLayer, TrackDeployment, wrangler}
  } catch (error) {
    return {error: String(error)}
  }
}

const driver = async (
  history: History,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const loaded = await loadDeploy()
  const controller = new AbortController()
  const killed = Promise.withResolvers<Outcome>()
  const clock = await Effect.runPromise(Effect.scoped(TestClock.make()))
  await Effect.runPromise(clock.setTime(STARTED_AT))
  const sent: Sent = {
    clock,
    isOver: false,
    kill: () => killed.resolve({ok: false, tag: 'killed', message: ''}),
    cancel: () => controller.abort(),
    comments: [],
    records: [],
    statuses: [],
    inFlight: 0,
    environmentCount: 0,
    isAnswering: history.held === 'no',
    isCut: false,
    holding: []
  }
  const upload: {state: Upload} = {state: 'not started'}
  vi.mocked(info).mockClear()
  vi.mocked(notice).mockClear()
  vi.mocked(warning).mockClear()
  stage(history)
  vi.stubGlobal('fetch', gitHubFetch(history, sent))
  let outcome: Outcome
  try {
    outcome =
      'error' in loaded
        ? {ok: false, tag: 'load', message: String(loaded.error)}
        : await Promise.race([
            killed.promise,
            Effect.runPromiseExit(
              // Suspended, so a call that throws is observed as a defect.
              Effect.suspend(() =>
                loaded.runDeploy({
                  deploy: deployStep(history, sent, upload, loaded),
                  gitHubEnvironment: 'preview',
                  pullRequestNumber: history.pullRequestNumber,
                  wranglerCommentOutput: history.commentOutput
                })
              ).pipe(
                Effect.provide(loaded.CommonLayer),
                Effect.provideService(Clock.Clock, clock)
              ),
              {signal: controller.signal}
            ).then(exit => outcomeOf(exit))
          ])
  } finally {
    sent.isOver = true
    vi.unstubAllGlobals()
  }
  observe('upload', upload.state)
  observe('outcome', outcome)
  observe('comments', sent.comments)
  observe('records', recordOf(sent))
  observe('infos', logged(info))
  observe('notices', logged(notice))
  observe('warnings', logged(warning))
}

// --- Check -------------------------------------------------------------------

type Trace = ReadonlyArray<{checkpoint: string; value: unknown}>

type Seen = {
  upload: Upload
  outcome: Outcome
  comments: Sent['comments']
  records: ReturnType<typeof recordOf>
  infos: ReadonlyArray<string>
  notices: ReadonlyArray<string>
  warnings: ReadonlyArray<string>
}

const seenIn = (trace: Trace): Seen =>
  Object.fromEntries(
    trace.map(({checkpoint, value}) => [checkpoint, value])
  ) as Seen

type Check = (
  history: History,
  trace: Trace,
  expected: Expected
) => ReturnType<typeof violation>

/** How the run ended. A cancel that came late may say so, or not. */
const endOf = (history: History, {outcome}: Seen, target: Target): Outcome =>
  isCancelledLate(history, target) && !outcome.ok && outcome.tag === 'cancelled'
    ? {ok: true}
    : outcome

/** A run that failed for `reason` before it got to the comment. */
const checkFailed = (
  law: string,
  seen: Seen,
  reason: (message: string) => boolean,
  uploads: ReadonlyArray<Upload>
) => {
  const {outcome, upload, comments, records} = seen
  if (outcome.ok || outcome.tag !== 'failure' || !reason(outcome.message)) {
    return violation('outcome', 'did not fail for the owed reason', law, {
      actual: outcome,
      expected: reason.toString()
    })
  }
  if (!uploads.includes(upload)) {
    return violation('upload', `the upload was ${upload}`, law)
  }
  // What a run cut short once Cloudflare had it records is that law's.
  return (
    differs('comments', law, comments, []) ??
    (upload === 'finished' ? pass : differs('records', law, records, [])) ??
    pass
  )
}

const checkFork: Check = (_history, trace, {target}) =>
  target.is === 'refused'
    ? checkFailed(
        LAW_FORK,
        seenIn(trace),
        message => /\bforks?\b/u.test(message),
        ['not started']
      )
    : pass

/** Notices: one that names the ref when the row owes it, and otherwise none. */
const checkNotices = (seen: Seen, owed: string | undefined) => {
  const {notices} = seen
  const right =
    owed === undefined
      ? notices.length === 0
      : notices.length === 1 && notices[0]?.includes(`'${owed}'`) === true
  return right
    ? pass
    : violation('notices', 'the notice is missing or not owed', LAW_TARGET, {
        actual: notices,
        expected: owed
      })
}

/** The step log says that nothing was commented on, and only then. */
const loggedDiffers = ({infos}: Seen, owed: boolean) =>
  differs(
    'infos',
    LAW_TARGET,
    infos.filter(message => /\bno pull request\b/iu.test(message)).length,
    owed ? 1 : 0
  )

const checkTarget: Check = (history, trace, {target, left}) => {
  const seen = seenIn(trace)
  switch (target.is) {
    case 'refused':
    case 'cancelled':
    case 'deploy stopped':
    case 'deploy failed': {
      return pass
    }
    case 'unsupported': {
      return checkFailed(
        LAW_TARGET,
        seen,
        message =>
          message ===
          `GitHub Action event name '${history.run.kind}' not supported.`,
        ['not started']
      )
    }
    case 'failure': {
      return checkFailed(
        LAW_TARGET,
        seen,
        message => target.naming.some(reason => message.includes(reason)),
        left?.isUploaded ? ['finished'] : ['not started', 'stopped']
      )
    }
    default: {
      const owed = target.is === 'pull request' ? [target.id] : []
      return (
        differs('outcome', LAW_TARGET, endOf(history, seen, target), {
          ok: true
        }) ??
        differs('upload', LAW_TARGET, seen.upload, 'finished') ??
        differs(
          'comments',
          LAW_TARGET,
          seen.comments.map(({subject}) => subject),
          owed
        ) ??
        loggedDiffers(seen, target.is === 'none') ??
        checkNotices(seen, target.is === 'none' ? target.notice : undefined)
      )
    }
  }
}

/** The one comment a deploy owes, when it sent it: the laws on its text. */
const commentIn = (trace: Trace, {target}: Expected) =>
  target.is === 'pull request' ? seenIn(trace).comments[0]?.body : undefined

const checkArrives: Check = (_history, trace, expected) => {
  const body = commentIn(trace, expected)
  if (body === undefined) {
    return pass
  }
  if (body.length > COMMENT_LIMIT) {
    return violation(
      'comments',
      `the comment has ${body.length} characters, over GitHub's ${COMMENT_LIMIT}`,
      LAW_ARRIVES
    )
  }
  const {details} = expected
  return (
    differs(
      'comments',
      LAW_ARRIVES,
      body.split('\n').slice(0, details.length),
      details
    ) ?? pass
  )
}

/**
 * The output section as CommonMark reads it: the lines before the code block,
 * and the text in it. A block opens with a fence, which may name the text's
 * language, and closes at the first line
 * that is only a fence at least as long, indented by at most three spaces. The
 * line ending before it is one character, so a `\r` the output ends with is
 * the output's.
 */
const readSection = (section: string) => {
  const opening = /(?:^|\n)(`{3,})([a-z]*)\n/u.exec(section)
  const [, fence, language] = opening ?? []
  if (!opening || fence === undefined || language === undefined) {
    return
  }
  const start = opening.index + opening[0].length
  const rest = section.slice(start)
  const closing = new RegExp(
    `(?:^|\\n|\\r) {0,3}\`{${fence.length},}[ \\t]*(?=\\r|\\n|$)`,
    'u'
  ).exec(rest)
  if (!closing) {
    return
  }
  return {
    before: section.slice(0, start - fence.length - language.length - 1),
    language,
    text: rest.slice(0, closing.index),
    after: rest.slice(closing.index + closing[0].length)
  }
}

const outputViolation = (difference: string) =>
  violation('comments', difference, LAW_OUTPUT)

const isHigh = (unit: string | undefined) =>
  /^[\uD800-\uDBFF]$/.test(unit ?? '')
const isLow = (unit: string | undefined) => /^[\uDC00-\uDFFF]$/.test(unit ?? '')

/**
 * The line above a cut output, and the only thing between the heading and the
 * block: short, and plain words, so none of the output leaks out of its block.
 */
const CUT_NOTE = /^(?=.{1,200}\n$)[A-Za-z ,.']*\bcut\b[A-Za-z ,.']*\n$/u

/** A cut output: its end, whole characters only, and as much as there is room for. */
const checkCut = (
  output: string,
  text: string,
  before: string,
  room: number
) => {
  if (!CUT_NOTE.test(before.slice(OUTPUT_HEADING.length + 3))) {
    return outputViolation('no one short line of prose says the output was cut')
  }
  if (!output.endsWith(text) || text.length === output.length) {
    return outputViolation('the code block does not show the end of the output')
  }
  const start = output.length - text.length
  if (isLow(output[start]) && isHigh(output[start - 1])) {
    return outputViolation('the cut splits a character')
  }
  const wider = isLow(output[start - 1]) && isHigh(output[start - 2]) ? 2 : 1
  return blockLength(output.slice(start - wider)) <= room
    ? outputViolation('there was room for more of the output')
    : pass
}

const checkOutput: Check = (_history, trace, expected) => {
  const body = commentIn(trace, expected)
  if (body === undefined) {
    return pass
  }
  const {details, output} = expected
  const detailLength = details.join('\n').length
  const section = body.slice(detailLength)
  if (output === undefined) {
    return differs('comments', LAW_OUTPUT, section, '') ?? pass
  }
  const read = readSection(section)
  if (!read || read.after !== '') {
    return outputViolation(
      'the output is not one code block that ends the comment'
    )
  }
  const heading = `\n\n${OUTPUT_HEADING}\n`
  if (!read.before.startsWith(heading)) {
    return outputViolation('the output has no heading')
  }
  const {before, text, language} = read
  const room = COMMENT_LIMIT - detailLength - language.length
  if (heading.length + blockLength(output) > room) {
    return checkCut(output, text, before, room - before.length)
  }
  return (
    differs('comments', LAW_OUTPUT, text, output) ??
    differs('comments', LAW_OUTPUT, before, heading) ??
    pass
  )
}

const checkRecord: Check = (history, trace, expected) => {
  const {target, late, comment, refusal: reason} = expected
  // What GitHub refuses of a run cancelled late is that law's.
  if (late && late.told !== 'recorded') {
    return pass
  }
  if (target.is === 'deploy failed') {
    const failed = seenIn(trace)
    return (
      differs('records', LAW_RECORD, failed.records, []) ??
      checkFailed(LAW_RECORD, failed, message => message === DEPLOY_FAILURE, [
        history.ends === 'uploading' ? 'failed' : 'finished'
      ])
    )
  }
  if (target.is !== 'none' && target.is !== 'pull request') {
    return pass
  }
  const deployment = DEPLOYMENTS[history.product]
  const seen = seenIn(trace)
  const {records, warnings} = seen
  const verdict =
    differs('outcome', LAW_RECORD, endOf(history, seen, target), {
      ok: true
    }) ??
    differs('records', LAW_RECORD, records, [
      recordOwed(deployment, {
        comment: comment === 'posted' ? COMMENT_ID : 'no comment',
        status: statusOwed('SUCCESS', deployment)
      })
    ])
  if (verdict || comment === 'no id') {
    return verdict ?? pass
  }
  const owed = comment === 'refused' ? 1 : 0
  return warnings.length === owed &&
    warnings.every(message => message.includes(reason))
    ? pass
    : violation(
        'warnings',
        'a refused comment owes one warning with its reason, and nothing else does',
        LAW_RECORD,
        {actual: warnings, expected: owed}
      )
}

/**
 * Says that the delete action can't find it. A warning about a deployment that
 * is recorded must not, and one about any other must.
 */
const LOST = /\b(?:never|not|can't|cannot)\b/iu

/** A message without the URLs and GitHub's reasons it quotes. */
const ownWords = (message: string, quoted: ReadonlyArray<string>) => {
  let words = message
  for (const text of quoted) {
    words = words.replaceAll(text, '')
  }
  return words
}

/** How the warning words what ended the run, by its target. */
const BLAMES = {
  cancelled: /\bcancel/iu,
  failure: /\bcheck failed\b/iu,
  'deploy stopped': /\bdeploy step\b/iu
} as const

/** What ended the run, as far as a message says: the one thing it may name. */
const blamed = (words: string) =>
  Object.entries(BLAMES).flatMap(([ending, words_]) =>
    words_.test(words) ? [ending] : []
  )

/**
 * One warning says what ended the run, what was left, and where to delete it
 * when nothing will.
 */
const checkLeftWarning = (
  {warnings}: Seen,
  {told, naming}: Told,
  ending: Target['is'],
  law: string
) => {
  const isLost = told === 'refused' || told === 'unknown'
  return warnings.length === (told === 'nothing' ? 0 : 1) &&
    warnings.every(
      message =>
        naming.every(text => message.includes(text)) &&
        LOST.test(ownWords(message, naming)) === isLost &&
        blamed(ownWords(message, naming)).join(' and ') === ending
    )
    ? pass
    : violation(
        'warnings',
        'a run that ends early does not say what it left deployed',
        law,
        {actual: warnings, expected: {told, naming, ending}}
      )
}

const checkCutShort: Check = (history, trace, {target, left}) => {
  const seen = seenIn(trace)
  if (!left) {
    return pass
  }
  const {outcome, upload, comments, records} = seen
  if (
    target.is === 'cancelled' &&
    (outcome.ok || outcome.tag !== 'cancelled')
  ) {
    return violation('outcome', 'the run was not cancelled', LAW_CUT, {
      actual: outcome,
      expected: 'cancelled'
    })
  }
  if (
    target.is === 'deploy stopped' &&
    (outcome.ok ||
      outcome.tag !== target.tag ||
      !outcome.message.includes(target.naming))
  ) {
    return violation(
      'outcome',
      'the run did not fail for the reason its deploy step did',
      LAW_CUT,
      {actual: outcome, expected: target}
    )
  }
  // A check that fails at once may do so before the deploy step starts.
  const isUnstarted = target.is === 'failure' && upload === 'not started'
  const unfinished = target.is === 'deploy stopped' ? 'failed' : 'stopped'
  const stopped = isUnstarted ? 'not started' : unfinished
  const deployment = DEPLOYMENTS[history.product]
  const isRecorded = left.told === 'recorded' || left.told === 'without status'
  return (
    differs(
      'upload',
      LAW_CUT,
      upload,
      left.isUploaded ? 'finished' : stopped
    ) ??
    differs('comments', LAW_CUT, comments, []) ??
    differs(
      'records',
      LAW_CUT,
      records,
      isRecorded
        ? [
            recordOwed(deployment, {
              comment: 'no comment',
              status:
                left.told === 'recorded'
                  ? statusOwed('ERROR', deployment)
                  : 'no status'
            })
          ]
        : []
    ) ??
    checkLeftWarning(
      seen,
      isUnstarted ? {told: 'nothing', naming: []} : left,
      target.is,
      LAW_CUT
    )
  )
}

/**
 * A run cancelled late owes its record, as the success it is, or a warning, and
 * keeps the comment's own warning apart from that.
 */
const checkLate: Check = (history, trace, {late, comment, refusal: reason}) => {
  if (!late) {
    return pass
  }
  const seen = seenIn(trace)
  const {outcome, upload, records} = seen
  if (!outcome.ok && outcome.tag !== 'cancelled') {
    return violation('outcome', 'a late cancel did not end as one', LAW_LATE, {
      actual: outcome,
      expected: 'cancelled'
    })
  }
  const deployment = DEPLOYMENTS[history.product]
  const status =
    late.told === 'recorded' ? statusOwed('SUCCESS', deployment) : 'no status'
  const isAboutComment = (message: string) =>
    comment === 'refused' &&
    message.includes(reason) &&
    blamed(ownWords(message, [reason])).length === 0
  const warnings = seen.warnings.filter(message => !isAboutComment(message))
  const isCommentOwed = comment === 'refused' ? 1 : 0
  return (
    differs('upload', LAW_LATE, upload, 'finished') ??
    differs(
      'records',
      LAW_LATE,
      records,
      late.told === 'refused'
        ? []
        : [
            recordOwed(deployment, {
              comment: comment === 'posted' ? COMMENT_ID : 'no comment',
              status
            })
          ]
    ) ??
    differs(
      'warnings',
      LAW_LATE,
      seen.warnings.length - warnings.length,
      isCommentOwed
    ) ??
    checkLeftWarning(
      {...seen, warnings},
      late.told === 'recorded' ? {told: 'nothing', naming: []} : late,
      'cancelled',
      LAW_LATE
    )
  )
}

// --- Properties --------------------------------------------------------------

/**
 * A generated history made to enter a state. What the state doesn't depend on
 * keeps varying: the product, the output, the null entry, and the pull requests
 * beside those given, except more of the run's own candidates.
 */
const on = (seed: History, given: Partial<History>): History => {
  const event: Run = given.run ?? {
    kind: 'pull_request',
    from: 'own',
    action: 'opened'
  }
  const name =
    ('name' in event && event.name) || ('branch' in event && event.branch)
  const isCandidate = isOwnOpen(name || '')
  const others = seed.pulls.filter(pull => !isCandidate(pull))
  return {
    ...seed,
    crowd: 0,
    pullRequestNumber: undefined,
    tip: 'the commit',
    lookup: 'answers',
    answer: 'posted',
    commentOutput: true,
    deploy: 'succeeds',
    ends: 'reported',
    environment: 'exists',
    cut: 'never',
    held: 'no',
    answersFirst: 'the environment',
    cloudflare: 'answers',
    record: 'nothing',
    silent: false,
    unheard: false,
    slow: 'nothing',
    tracked: 'whole',
    ...given,
    run: event,
    pulls: [...(given.pulls ?? []), ...others].slice(0, 6),
    foreign: [...(given.foreign ?? []), ...seed.foreign].slice(0, 3)
  }
}

const dispatchOf = (
  name: string,
  refType: 'heads' | 'tags' = 'heads'
): Run => ({kind: 'workflow_dispatch', refType, name})

const workflowRunOf = (by: string, from: Head = 'own'): Run => ({
  kind: 'workflow_run',
  by,
  from,
  branch: 'dev'
})

const ownPull = (name: string): Pull => ({
  branch: name,
  from: 'own',
  open: true,
  current: true
})

const foreignPull = (number: number): Foreign => ({
  number,
  branch: 'dev',
  current: true
})

const longOutput = (fill: string, past: number, tail: Array<string> = []) =>
  ({size: 'long', fill, past, tail}) as const

/** Runs cut short, and those a late cancel or a late answer doesn't cut. */
const cutsShort: ReadonlyArray<{
  state: string
  given: Partial<History>
  /** Set when wrangler hasn't reported, which production is not asked for. */
  isUnreported?: true
}> = [
  {
    state: 'cancelled before the upload ends',
    given: {cut: 'uploading'},
    isUnreported: true
  },
  {
    state: 'cancelled, and wrangler reports while it is stopped',
    given: {cut: 'stopping'}
  },
  {
    state: 'cancelled before wrangler reports',
    given: {cut: 'created'},
    isUnreported: true
  },
  {
    state: 'cancelled and Cloudflare gives no answer',
    given: {cut: 'created', cloudflare: 'gives no answer'},
    isUnreported: true
  },
  {
    state: 'cancelled and the answer from Cloudflare is nonsense',
    given: {cut: 'created', cloudflare: 'answers nonsense'},
    isUnreported: true
  },
  {
    state: 'a crash before the upload ends',
    given: {deploy: 'crashes', ends: 'uploading'},
    isUnreported: true
  },
  {
    state: 'a crash before wrangler reports',
    given: {deploy: 'crashes', ends: 'created'},
    isUnreported: true
  },
  {state: 'a crash once wrangler has reported', given: {deploy: 'crashes'}},
  {
    state: 'a crash and GitHub refuses the record',
    given: {deploy: 'crashes', record: 'the deployment'}
  },
  {
    state: 'a timeout before the upload ends',
    given: {deploy: 'times out', ends: 'uploading'},
    isUnreported: true
  },
  {
    state: 'a timeout before wrangler reports',
    given: {deploy: 'times out', ends: 'created'},
    isUnreported: true
  },
  {state: 'a timeout once wrangler has reported', given: {deploy: 'times out'}},
  {
    state: 'a timeout and Cloudflare gives no answer',
    given: {
      deploy: 'times out',
      ends: 'created',
      cloudflare: 'gives no answer'
    },
    isUnreported: true
  },
  {
    state: 'a deploy step that fails before wrangler reports',
    given: {deploy: 'fails', ends: 'created'}
  },
  {state: 'cancelled once wrangler has reported', given: {cut: 'reported'}},
  {
    state: 'cancelled before GitHub answers the checks',
    given: {cut: 'reported', held: 'past the cut'}
  },
  {
    state: 'cancelled once the deploy step is over',
    given: {cut: 'over', held: 'past the cut'}
  },
  {
    state: 'cancelled and GitHub refuses the record',
    given: {cut: 'reported', record: 'the deployment'}
  },
  {
    state: 'cancelled and GitHub refuses the environment',
    given: {cut: 'reported', held: 'past the cut', record: 'the environment'}
  },
  {
    state: 'cancelled and GitHub refuses the environment it already gave',
    given: {cut: 'reported', record: 'the environment'}
  },
  {
    state: 'cancelled and GitHub gives the record no id',
    given: {cut: 'reported', record: 'the id'}
  },
  {
    state: 'cancelled and GitHub refuses the status',
    given: {cut: 'reported', record: 'its status'}
  },
  {
    state: 'cancelled and GitHub never answers the record',
    given: {cut: 'reported', record: 'the deployment', silent: true}
  },
  {
    state: 'cancelled and GitHub never answers the status',
    given: {cut: 'reported', record: 'its status', silent: true}
  },
  {
    state: 'cancelled and GitHub never answers for the environment',
    given: {
      cut: 'reported',
      held: 'past the cut',
      record: 'the environment',
      silent: true
    }
  },
  {
    state: 'cancelled and GitHub is slow, then never answers',
    given: {
      cut: 'reported',
      slow: 'the deployment',
      record: 'its status',
      silent: true
    }
  },
  {
    state: 'cancelled and GitHub is slow to record',
    given: {cut: 'reported', slow: 'the deployment'}
  },
  {
    state: 'a check that fails and GitHub never answers the record',
    given: {
      cut: 'reported',
      held: 'until the cut',
      pullRequestNumber: 9,
      record: 'the deployment',
      silent: true
    }
  },
  {
    state: 'a check that fails once Cloudflare has the deployment',
    given: {cut: 'created', held: 'until the cut', pullRequestNumber: 9},
    isUnreported: true
  },
  {
    state: 'a lookup that fails after GitHub gave the environment',
    given: {
      cut: 'reported',
      held: 'until the cut',
      pullRequestNumber: 9,
      record: 'the environment'
    }
  },
  {
    state: 'a lookup that fails before GitHub gives the environment',
    given: {
      cut: 'reported',
      held: 'until the cut',
      answersFirst: 'the lookup',
      pullRequestNumber: 9,
      record: 'the environment'
    }
  },
  {
    state: 'a check that fails once the deploy step is over',
    given: {cut: 'over', held: 'until the cut', pullRequestNumber: 9}
  },
  {
    state: 'a missing environment once Cloudflare has the deployment',
    given: {cut: 'reported', held: 'until the cut', environment: 'missing'}
  },
  {
    state: 'a check that fails and Cloudflare gives no answer',
    given: {pullRequestNumber: 9, cloudflare: 'gives no answer'},
    isUnreported: true
  },
  {
    state: 'checks answered once the deploy step is over',
    given: {held: 'until the cut'}
  },
  {state: 'cancelled while the comment is sent', given: {cut: 'commenting'}},
  {
    state: 'cancelled while the deployment is recorded',
    given: {cut: 'recording'}
  },
  {
    state: 'cancelled late and GitHub never answers the comment',
    given: {cut: 'commenting', unheard: true}
  },
  {
    state: 'cancelled late and GitHub never answers the comment or the record',
    given: {
      cut: 'commenting',
      unheard: true,
      record: 'the deployment',
      silent: true
    }
  },
  {
    state: 'cancelled late and GitHub is slow with the comment',
    given: {cut: 'commenting', slow: 'the comment'}
  },
  {
    state: 'cancelled late and GitHub is slow to record',
    given: {cut: 'recording', slow: 'the deployment'}
  },
  {
    state: 'cancelled late and GitHub never answers the record',
    given: {cut: 'recording', record: 'the deployment', silent: true}
  },
  {
    state: 'cancelled late and GitHub never answers the status',
    given: {cut: 'recording', record: 'its status', silent: true}
  },
  {
    state: 'cancelled late and GitHub refuses the record',
    given: {cut: 'commenting', record: 'the deployment'}
  },
  {
    state: 'cancelled late and GitHub refuses the status',
    given: {cut: 'commenting', record: 'its status'}
  },
  {
    state: 'cancelled late and GitHub gives the record no id',
    given: {cut: 'recording', record: 'the id'}
  }
]

/** Each names a state and what a history needs to enter it. */
const situations: ReadonlyArray<{
  name: string
  enters: Array<string>
  given: Partial<History>
}> = [
  {
    name: "a fork's pull request opens",
    enters: ["a fork's pull request"],
    given: {run: {kind: 'pull_request', from: 'fork', action: 'opened'}}
  },
  {
    name: "a fork's pull request started a workflow_run, with pr-number",
    enters: ['a fork started a workflow_run', 'a fork with pr-number set'],
    given: {
      run: workflowRunOf('pull_request', 'fork'),
      pulls: [ownPull('dev')],
      pullRequestNumber: 1
    }
  },
  {
    name: 'the head repository was deleted',
    enters: ['a head whose repository is gone'],
    given: {run: workflowRunOf('pull_request', 'gone')}
  },
  {
    name: "a deleted repository's pull request",
    enters: ['a head whose repository is gone'],
    given: {run: {kind: 'pull_request', from: 'gone', action: 'opened'}}
  },
  ...(
    [
      ['parent', 'a head in the parent repository'],
      ['sibling', 'a head in a fork with the same owner']
    ] as const
  ).flatMap(([from, state]) => [
    {
      name: `${state}, on a pull request`,
      enters: [state],
      given: {run: {kind: 'pull_request', from, action: 'opened'} as const}
    },
    {
      name: `${state}, on a workflow_run`,
      enters: [state],
      given: {run: workflowRunOf('pull_request', from)}
    }
  ]),
  {
    name: 'an own pull request where this repository is a fork',
    enters: ['an own pull request in a repository that is a fork'],
    given: {ownIsFork: true}
  },
  {
    name: "a dispatch of main, headed by a fork's main",
    enters: ['a dispatch whose branch only a fork heads'],
    given: {run: dispatchOf('main'), crowd: 1}
  },
  {
    name: 'a dispatch of dev, with 96 from forks before its own',
    enters: ['a dispatch with many fork pull requests before its own'],
    given: {run: dispatchOf('dev'), crowd: 96, pulls: [ownPull('dev')]}
  },
  {
    name: 'a dispatch of tag v1, beside a branch v1',
    enters: ['a dispatched tag named like a headed branch'],
    given: {run: dispatchOf('v1', 'tags'), pulls: [ownPull('v1')]}
  },
  {
    name: "a workflow_run that lists only #1 of someone's fork",
    enters: ['a workflow_run that lists only a pull request in a fork'],
    given: {
      run: workflowRunOf('push'),
      pulls: [{...ownPull('main'), open: false}],
      foreign: [foreignPull(1)]
    }
  },
  {
    name: "a workflow_run that lists its own #1 and a fork's #5",
    enters: ['a workflow_run that lists its own and one in a fork'],
    given: {
      run: workflowRunOf('pull_request'),
      pulls: [ownPull('dev')],
      foreign: [foreignPull(5)]
    }
  },
  {
    name: 'a workflow_run with two of its own',
    enters: ['a workflow_run with several of its own'],
    given: {
      run: workflowRunOf('pull_request'),
      pulls: [ownPull('dev'), ownPull('dev')]
    }
  },
  {
    name: 'a push started a workflow_run, and no pull request',
    enters: ['a push started a workflow_run with none'],
    given: {run: workflowRunOf('push')}
  },
  {
    name: 'a push started a workflow_run, and a newer push came first',
    enters: ['a push started a workflow_run whose branch moved on'],
    given: {run: workflowRunOf('push'), tip: 'a newer commit'}
  },
  {
    name: 'a pushed tag started a workflow_run',
    enters: ['a pushed tag started a workflow_run'],
    given: {run: workflowRunOf('push'), tip: 'no branch'}
  },
  ...(['refuses', 'refuses twice'] as const).map(lookup => ({
    name: `GitHub ${lookup} to say where a pushed branch is`,
    enters: ['a push started a workflow_run, and the branch lookup is refused'],
    given: {run: workflowRunOf('push'), lookup}
  })),
  {
    name: 'a pull request started a workflow_run, and moved on',
    enters: ['a pull request started a workflow_run with none'],
    given: {
      run: workflowRunOf('pull_request'),
      pulls: [{...ownPull('dev'), current: false}]
    }
  },
  {
    name: 'a pull request closes',
    enters: ['a closed pull request'],
    given: {run: {kind: 'pull_request', from: 'own', action: 'closed'}}
  },
  {
    name: 'pr-number 9 of 1',
    enters: ['pr-number names no pull request'],
    given: {pulls: [ownPull('dev')], pullRequestNumber: 9}
  },
  {
    name: 'GitHub refuses the lookup of pr-number 1',
    enters: ['a refused lookup'],
    given: {
      pulls: [ownPull('dev')],
      pullRequestNumber: 1,
      lookup: 'refuses'
    }
  },
  {
    name: 'a create event',
    enters: ['an unsupported event'],
    given: {run: {kind: 'create', name: 'dev'}}
  },
  {
    name: 'the longest output that fits',
    enters: ['a comment with output that just fits'],
    given: {output: longOutput('x', 0)}
  },
  {
    name: 'one character over',
    enters: ['a comment with output that is cut'],
    given: {output: longOutput('x', 1)}
  },
  {
    name: 'a long output of emoji',
    enters: ['a comment with output that is cut'],
    given: {output: longOutput('🌎', 200)}
  },
  {
    name: 'a long output of emoji, cut one unit later',
    enters: ['a comment with output that is cut'],
    given: {output: longOutput('🌎', 200, ['x'])}
  },
  ...[[], ['x'], ['x', 'x']].map(tail => ({
    name: `a long output of emoji between letters, then ${tail.length} more`,
    enters: ['a comment with output that is cut'],
    given: {output: longOutput('🌎x', 200, tail)}
  })),
  {
    name: 'a long output of the last one-unit character',
    enters: ['a comment with output that is cut'],
    given: {output: longOutput('\uFFFF', 200)}
  },
  ...(['pr-number', 'dispatch'] as const).flatMap(kind =>
    (['has no nodes', 'has no repository', 'has no data'] as const).map(
      lookup => ({
        name: `the lookup of a ${kind} ${lookup}`,
        enters: ['a lookup answered without pull requests'],
        given: {
          run: dispatchOf('dev'),
          pulls: [ownPull('dev')],
          lookup,
          pullRequestNumber: kind === 'pr-number' ? 1 : undefined
        }
      })
    )
  ),
  ...(['has no nodes', 'has no repository', 'has no data'] as const).map(
    lookup => ({
      name: `the lookup of a pushed branch ${lookup}`,
      enters: ['a branch lookup answered without a commit'],
      given: {run: workflowRunOf('push'), lookup}
    })
  ),
  {
    name: 'a dispatch whose list starts with a null',
    enters: ['a dispatch whose list has a null'],
    given: {
      run: dispatchOf('dev'),
      pulls: [ownPull('dev')],
      nullEntry: true
    }
  },
  {
    name: 'GitHub answers the comment with no data',
    enters: ['a comment posted without an id'],
    given: {answer: 'no data'}
  },
  {
    name: 'GitHub answers the comment with no payload',
    enters: ['a comment posted without an id'],
    given: {answer: 'no payload'}
  },
  {
    name: 'a long output of backticks',
    enters: ['a comment with output that is cut'],
    given: {output: longOutput('`', 5000)}
  },
  {
    name: 'wrangler-comment-output is false',
    enters: ['a comment without its output'],
    given: {commentOutput: false}
  },
  {
    name: 'GitHub refuses the comment',
    enters: ['a refused comment'],
    given: {answer: 'refused'}
  },
  {
    name: 'the token may not comment',
    enters: ['a comment refused for a missing permission'],
    given: {answer: 'refused', refusal: 'FORBIDDEN'}
  },
  {
    name: 'GitHub answers the comment with no id',
    enters: ['a comment posted without an id'],
    given: {answer: 'no node'}
  },
  {
    name: 'GitHub answers the comment with no edge',
    enters: ['a comment posted without an id'],
    given: {answer: 'no edge'}
  },
  {
    name: 'a dispatch with two of its own',
    enters: ['a dispatch with several of its own'],
    given: {
      run: dispatchOf('dev'),
      pulls: [ownPull('dev'), ownPull('dev')]
    }
  },
  {
    name: 'a dispatch whose own is the 100th listed',
    enters: ['a dispatch whose own is the last one listed'],
    given: {
      run: dispatchOf('dev'),
      crowd: 99,
      nullEntry: false,
      pulls: [ownPull('dev')]
    }
  },
  {
    name: 'a dispatch whose own is the 101st listed',
    enters: ['a dispatch whose own comes after the list ends'],
    given: {run: dispatchOf('dev'), crowd: 100, pulls: [ownPull('dev')]}
  },
  {
    name: 'a push started a workflow_run with two of its own',
    enters: ['a push started a workflow_run with several of its own'],
    given: {
      run: workflowRunOf('push'),
      pulls: [ownPull('dev'), ownPull('dev')]
    }
  },
  {
    name: 'a push started a workflow_run, and its pull request moved on',
    enters: ['a push started a workflow_run whose pull request moved on'],
    given: {
      run: workflowRunOf('push'),
      pulls: [{...ownPull('dev'), current: false}]
    }
  },
  {
    name: 'a dispatch started a workflow_run, and no pull request',
    enters: ['a dispatch started a workflow_run with none'],
    given: {run: workflowRunOf('workflow_dispatch')}
  },
  ...OTHER_STARTERS.filter(by => by !== 'workflow_dispatch').map(by => ({
    name: `${by} started a workflow_run, and no pull request`,
    enters: ['another event started a workflow_run with none'],
    given: {run: workflowRunOf(by)}
  })),
  {
    name: 'the GitHub Environment is missing',
    enters: ['a GitHub Environment that does not exist'],
    given: {environment: 'missing'}
  },
  ...cutsShort.flatMap(({state, given, isUnreported}) =>
    (['pages', 'preview', 'production'] as const)
      .filter(product => !isUnreported || product !== 'production')
      .map(product => ({
        name: `${state} (${product})`,
        enters: [state],
        given: {...given, product}
      }))
  ),
  ...(['the data', 'the payload'] as const).map(record => ({
    name: `cancelled and GitHub answers the record without ${record}`,
    enters: ['cancelled and GitHub gives the record no id'],
    given: {cut: 'reported', record} as const
  })),
  ...(
    [
      'without an id',
      'with two ids',
      'without a URL',
      'without a log URL'
    ] as const
  ).map(tracked => ({
    name: `cancelled with a deployment ${tracked}`,
    enters: ['cut short with a deployment that can not be recorded'],
    given: {cut: 'reported', tracked} as const
  })),
  {
    name: 'cancelled before wrangler reports production',
    enters: ['production deployed, and wrangler had not reported it'],
    given: {cut: 'created', product: 'production'}
  },
  {
    name: 'cancelled before the upload of production ends',
    enters: ['production stopped before the upload ends'],
    given: {cut: 'uploading', product: 'production'}
  },
  {
    name: 'the deploy step fails',
    enters: ['a deploy step that fails'],
    given: {deploy: 'fails'}
  }
]

const constructed = situations.map(({given, ...situation}) => ({
  ...situation,
  build: (seed: History): History => on(seed, given)
}))

const LIMITS =
  "The comment limit is counted in UTF-16 units, GitHub's message says characters. A workflow_run that neither a push nor a pull request started fails with no candidates, as one a pull request started does. GitHub always accepts the deployment of a run that isn't cut short. Whether a comment posted without an id warns is not checked. The check reads backtick fences only, and wants the shortest safe one when output is cut; it finds the output by the heading comment.test.ts shows, and the line about a cut by the word cut, in plain words. Pull requests come in the order GitHub lists them. A workflow_run started by pushing a tag named like a branch is not told from one for the branch. A branch that moves on after GitHub is asked is not seen. The deploy step is a stand-in: how a product passes on what wrangler reported, and asks Cloudflare for what it hadn't, is in its unit tests. There, a Preview's is not looked up without the Worker's name in the inputs, nor a production one's at all, which a warning says. A build that Cloudflare doesn't finish in 10 minutes is a failure the deploy step reports, so it records nothing. The lookup can take a deployment that another run made of the same commit and branch meanwhile for this run's. The signals are tested in run.test.ts. A GitHub that takes the record without saying so is warned about as one that doesn't take it. Nothing limits the wait for the comment, or for the record, of a run that is never cancelled. That stopping the upload stops every wrangler process is tested in utils.test.ts."

const DECISION = 'Decisions by Andy Kenward (GitHub andykenward), 2026-12-22'

const common = {
  histories: {
    arbitrary,
    states: [...new Set(constructed.flatMap(history => history.enters))],
    runs: 100,
    fixedSeeds: [1],
    constructed
  },
  model,
  reached: (_history: History, _trace: unknown, expected: Expected) =>
    expected.reach,
  driver
}

/** A calibration that rewrites one checkpoint's value. */
const observationAs =
  <T>(checkpoint: string, change: (value: T) => T) =>
  (trace: Trace): Trace =>
    trace.map(observation =>
      observation.checkpoint === checkpoint
        ? {...observation, value: change(observation.value as T)}
        : observation
    )

const bodyAs = (change: (body: string) => string) =>
  observationAs('comments', (comments: Sent['comments']) =>
    comments.map(comment => ({...comment, body: change(comment.body)}))
  )

oracleProperty({
  ...common,
  owns: [
    'src/common/deploy.ts',
    'src/common/github/comment.ts',
    'src/common/github/workflow-event/fork.ts',
    'src/common/github/workflow-event/types.ts'
  ],
  id: LAW_FORK,
  law: {
    statement:
      'For every pull_request or workflow_run run whose head is in another repository, or whose head repository is gone, the deploy fails before its deploy step starts, with a message that names forks, even with pr-number set, and sends no comment and no deployment.',
    authority: `${DECISION}: fork pull requests are not supported, because their code would run with the Cloudflare API token; README.md, "Pull requests from forks".`,
    limits: LIMITS
  },
  check: checkFork,
  calibrations: [
    {
      name: 'starts the upload first',
      law: LAW_FORK,
      history: {constructed: "a fork's pull request opens"},
      corrupt: observationAs('upload', () => 'stopped')
    },
    {
      name: 'fails without saying why',
      law: LAW_FORK,
      history: {constructed: 'the head repository was deleted'},
      corrupt: observationAs('outcome', () => ({
        ok: false,
        tag: 'failure',
        message: NO_MATCH
      }))
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/deploy.ts',
    'src/common/github/comment.ts',
    'src/common/github/workflow-event/types.ts'
  ],
  id: LAW_TARGET,
  law: {
    statement:
      "For every other run, the comment goes to the one pull request of this repository its row names: pr-number's; a pull_request event's own, unless closed; the first open one headed by a dispatched branch of this repository, among the first 100 GitHub lists on that branch name, forks' included; the one a workflow_run lists for its branch and commit; none on a push. With none, pr-number and a workflow_run fail the step and stop the upload, except that a workflow_run a push started deploys without a comment when it lists no pull request of this repository for the branch, not even at another commit, and GitHub doesn't say the branch is now at another commit, and a dispatch, a tag's always, logs a notice; the step log says when there was none to comment on. Several for a workflow_run fail the step, whatever started it, as do a lookup GitHub refuses and a GitHub Environment that does not exist; both stop the upload. Any other event fails before the deploy step starts.",
    authority: `README.md, "Which pull request gets the comment" and "How it works": "If either fails, the upload is stopped and the step fails straight away"; "Any other event fails the step"; __tests__/common/github/comment.test.ts, "should not comment on a closed pull request", for the log line. ${DECISION}: only this repository's pull requests count, a dispatched tag gets no comment, and a workflow_run that a push started deploys without one, unless its branch has moved on, so an older build never replaces a newer one; the step log says when there was no pull request; a dispatch looks at 100.`,
    limits: LIMITS
  },
  check: checkTarget,
  calibrations: [
    {
      name: "comments on a fork's pull request",
      law: LAW_TARGET,
      history: {constructed: "a dispatch of main, headed by a fork's main"},
      corrupt: observationAs('comments', () => [
        {subject: 'PR_crowd_1001', body: ''}
      ])
    },
    {
      name: 'says nothing about a dispatch without a comment',
      law: LAW_TARGET,
      history: {constructed: 'a dispatch of tag v1, beside a branch v1'},
      corrupt: observationAs('notices', () => [])
    },
    {
      name: 'finishes the upload before it fails',
      law: LAW_TARGET,
      history: {constructed: 'pr-number 9 of 1'},
      corrupt: observationAs('upload', () => 'finished')
    },
    {
      name: 'deploys an older commit over a newer one',
      law: LAW_TARGET,
      history: {
        constructed:
          'a push started a workflow_run, and a newer push came first'
      },
      corrupt: observationAs('outcome', () => ({ok: true}))
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/deploy.ts',
    'src/common/github/comment.ts',
    'src/common/github/workflow-event/types.ts'
  ],
  id: LAW_ARRIVES,
  law: {
    statement:
      'For every deployment and every output, the comment is at most 65,536 characters and starts with every detail line: the product, event, Cloudflare environment, project or Worker, commit, URL and alias URL.',
    authority: `README.md: "Comment the deployment URL on the pull request"; GitHub's refusal, "Body is too long (maximum is 65536 characters)". ${DECISION}: every comment fits and has every detail line, the URLs included, whatever the output. The commit is the run's, as context.oracle.ts reads it: GITHUB_SHA, a pull request's merge commit, or a workflow_run's head_sha.`,
    limits: LIMITS
  },
  check: checkArrives,
  calibrations: [
    {
      name: 'posts a comment over the limit',
      law: LAW_ARRIVES,
      history: {constructed: 'the longest output that fits'},
      corrupt: bodyAs(body => `${body} `)
    },
    {
      name: 'cuts the URLs with the output',
      law: LAW_ARRIVES,
      history: {constructed: 'one character over'},
      corrupt: bodyAs(body => body.slice(300))
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/deploy.ts',
    'src/common/github/comment.ts',
    'src/common/github/workflow-event/types.ts'
  ],
  id: LAW_OUTPUT,
  law: {
    statement:
      "For every output, the comment ends with it unchanged in one code block that nothing in it can close, or leaves it out when wrangler-comment-output is false; when it doesn't fit, the block holds as much of its end as does, never half a character, under one short line of plain words that says it was cut.",
    authority: `README.md, Inputs, wrangler-comment-output; __tests__/common/github/comment.test.ts, "fences the Wrangler output … so it cannot close the block". ${DECISION}: keep the end and say it was cut.`,
    limits: LIMITS
  },
  check: checkOutput,
  calibrations: [
    {
      name: 'cuts more than it has to',
      law: LAW_OUTPUT,
      history: {constructed: 'one character over'},
      corrupt: bodyAs(body => body.replace('x\n```', '\n```'))
    },
    {
      name: 'splits an emoji',
      law: LAW_OUTPUT,
      history: {constructed: 'a long output of emoji'},
      corrupt: bodyAs(body => {
        // The first half of the block's first character.
        const start = body.search(/\n\p{Extended_Pictographic}/u) + 1
        return body.slice(0, start) + body.slice(start + 1)
      })
    },
    {
      name: 'cuts without saying so',
      law: LAW_OUTPUT,
      history: {constructed: 'a long output of emoji, cut one unit later'},
      corrupt: bodyAs(body =>
        body.replace(/(### Wrangler Output\n)[^`]*/u, '$1')
      )
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/deploy.ts',
    'src/common/github/comment.ts',
    'src/common/github/workflow-event/types.ts',
    'src/common/github/deployment/create.ts#createGitHubDeployment'
  ],
  id: LAW_RECORD,
  law: {
    statement:
      "For every deploy that succeeds, one GitHub Deployment is recorded in the GitHub Environment, on the run's ref, described by its product and id, with the deployment's URL and a success status that links to it and to its Cloudflare build log, holding the posted comment's id, or none when nothing was posted or GitHub returned no id; a comment GitHub refuses only warns, once, with the reason. A deploy step that reports a failure fails the run with its own reason, with no comment and no GitHub Deployment.",
    authority: `README.md, "How it works": "If posting the comment fails, the step warns and carries on, so the deployment is still recorded", "with a success status that links to the deployment URL and its Cloudflare build log", and step 2, on a failed build; __tests__/common/github/deployment/create.test.ts, the description; delete/README.md, which finds the comment by that id. ${DECISION}: the record holds the posted comment's id, and a comment GitHub refuses, whatever its reason, only warns and leaves the record without one.`,
    limits: LIMITS
  },
  check: checkRecord,
  calibrations: [
    {
      name: "loses the posted comment's id",
      law: LAW_RECORD,
      history: {constructed: 'the longest output that fits'},
      corrupt: observationAs('records', (records: Seen['records']) =>
        records.map(record => ({...record, comment: 'no comment'}))
      )
    },
    {
      name: 'hides that the comment was refused',
      law: LAW_RECORD,
      history: {constructed: 'GitHub refuses the comment'},
      corrupt: observationAs('warnings', () => [])
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/deploy.ts',
    'src/common/github/deployment/create.ts#createGitHubDeployment'
  ],
  id: LAW_CUT,
  law: {
    statement:
      "For every run that the job's cancel, a failed check, a bug in the deploy step or wrangler's time limit ends before the comment, wrangler is stopped, nothing is commented on, and what it had deployed by then, reported or not, is recorded in one GitHub Deployment, with the product's payload, no comment id and an error status that links to it and to its Cloudflare build log, so the delete action can find it; one warning names it, and says which of these ended the run, which fails with that reason. When GitHub refuses the record, or the environment is missing, the warning gives its Cloudflare dashboard page and the reason; when GitHub refuses only the status, the warning gives the URL and the reason, and doesn't call the deployment lost. A GitHub that never answers has refused, for that reason, and the run ends before the runner would kill a cancelled job, which is 4 seconds into the record when wrangler took 2 to stop and Cloudflare 4 to answer; a GitHub that takes 2 seconds over one of its answers has not refused. When it isn't known whether there is one, the warning gives the reason, and when what the deploy step says it deployed can't be recorded, there is still one warning. That is so for every Workers production deployment that wrangler hadn't reported, whether or not there is one. When there is none, nothing is recorded or warned about.",
    authority: `${DECISION}: "For every cancel, either Wrangler is stopped before it uploads, or the deployment it reported is recorded so the delete action can find it"; a warning names the recorded deployment, or gives its dashboard page and the reason when GitHub refuses the record; Cloudflare is asked for a deployment that wrangler created but had not reported, except a Workers production one, which since 2026-12-23 a warning says may be live; a failed check is treated as a cancel is; a deployment GitHub recorded without its status is said to be recorded; a GitHub that never answers the record is treated as one that refuses it. GitHub Docs, "Workflow cancellation": the runner waits 7500 ms after SIGINT and 2500 ms after SIGTERM, then kills the process tree. Decision by Andy Kenward (GitHub andykenward), 2026-12-22: a deploy step that crashes, or whose wrangler runs out of time, is treated as a cancel is. README.md, "How it works": "with an error status".`,
    limits: LIMITS
  },
  check: checkCutShort,
  calibrations: [
    {
      name: 'records nothing once wrangler has reported',
      law: LAW_CUT,
      history: {
        constructed: 'cancelled once wrangler has reported (pages)'
      },
      corrupt: observationAs('records', () => [])
    },
    {
      name: 'records nothing before wrangler reports',
      law: LAW_CUT,
      history: {
        constructed: 'cancelled before wrangler reports (pages)'
      },
      corrupt: observationAs('records', () => [])
    },
    {
      name: 'says nothing when Cloudflare gives no answer',
      law: LAW_CUT,
      history: {
        constructed: 'cancelled and Cloudflare gives no answer (preview)'
      },
      corrupt: observationAs('warnings', () => [])
    },
    {
      name: 'says nothing of a deployment GitHub refused to record',
      law: LAW_CUT,
      history: {
        constructed: 'cancelled and GitHub refuses the record (pages)'
      },
      corrupt: observationAs('warnings', () => [])
    },
    {
      name: 'waits for GitHub until the runner kills the run',
      law: LAW_CUT,
      history: {
        constructed: 'cancelled and GitHub never answers the record (pages)'
      },
      corrupt: observationAs('outcome', () => ({
        ok: false,
        tag: 'killed',
        message: ''
      }))
    },
    {
      name: 'gives up on a GitHub that is only slow',
      law: LAW_CUT,
      history: {constructed: 'cancelled and GitHub is slow to record (pages)'},
      corrupt: observationAs('records', () => [])
    },
    {
      name: 'calls a deployment lost whose status GitHub never answered',
      law: LAW_CUT,
      history: {
        constructed: 'cancelled and GitHub never answers the status (pages)'
      },
      corrupt: observationAs('warnings', (warnings: Seen['warnings']) =>
        warnings.map(message => message.replace('can find it', "can't find it"))
      )
    },
    {
      name: 'records nothing when the deploy step crashes',
      law: LAW_CUT,
      history: {constructed: 'a crash once wrangler has reported (pages)'},
      corrupt: observationAs('records', () => [])
    },
    {
      name: 'blames a check for a timeout',
      law: LAW_CUT,
      history: {constructed: 'a timeout once wrangler has reported (pages)'},
      corrupt: observationAs('warnings', (warnings: Seen['warnings']) =>
        warnings.map(message =>
          message.replace('The deploy step failed', 'A check failed')
        )
      )
    },
    {
      name: 'links the error status to the wrong URL',
      law: LAW_CUT,
      history: {constructed: 'cancelled once wrangler has reported (pages)'},
      corrupt: observationAs('records', (records: Seen['records']) =>
        records.map(record => ({
          ...record,
          status: record.status.replace(/at \S+,/u, 'at https://example.org,')
        }))
      )
    },
    {
      name: 'loses the id of the Preview',
      law: LAW_CUT,
      history: {constructed: 'cancelled once wrangler has reported (preview)'},
      corrupt: observationAs('records', (records: Seen['records']) =>
        records.map(record => ({
          ...record,
          cloudflare: {...(record.cloudflare as object), previewId: undefined}
        }))
      )
    },
    {
      name: 'lets the upload finish',
      law: LAW_CUT,
      history: {
        constructed: 'cancelled before the upload ends (preview)'
      },
      corrupt: observationAs('upload', () => 'finished')
    },
    {
      name: 'marks a deploy cut short as a success',
      law: LAW_CUT,
      history: {
        constructed: 'cancelled once wrangler has reported (preview)'
      },
      corrupt: observationAs('records', (records: Seen['records']) =>
        records.map(record => ({
          ...record,
          status: record.status.replace('ERROR', 'SUCCESS')
        }))
      )
    },
    {
      name: 'leaves the upload running',
      law: LAW_CUT,
      history: {
        constructed: 'cancelled before the upload ends (pages)'
      },
      corrupt: observationAs('upload', () => 'running')
    },
    {
      name: 'says that a recorded deployment is lost',
      law: LAW_CUT,
      history: {
        constructed: 'cancelled once wrangler has reported (pages)'
      },
      corrupt: observationAs('warnings', (warnings: Seen['warnings']) =>
        warnings.map(message => `${message} The delete action can't find it.`)
      )
    },
    {
      name: 'records nothing when a check fails late',
      law: LAW_CUT,
      history: {
        constructed:
          'a check that fails once Cloudflare has the deployment (pages)'
      },
      corrupt: observationAs('records', () => [])
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/deploy.ts',
    'src/common/github/deployment/create.ts#createGitHubDeployment'
  ],
  id: LAW_LATE,
  law: {
    statement:
      "For every run cancelled after its deploy step, while its comment or its GitHub Deployment is sent, the deployment is recorded as a deploy that succeeds is, with a success status and the posted comment's id, or one warning says that the run was cancelled and gives the reason, with its Cloudflare dashboard page when GitHub refused the record and its URL when GitHub refused only the status. A GitHub that never answers has refused, for that reason, the comment too, which costs the record only the comment's id. All of it is done before the runner kills the job, 10 seconds after the cancel; a GitHub that takes 2 seconds over one of its answers has not refused.",
    authority:
      'Decision by Andy Kenward (GitHub andykenward), 2026-12-23: "For every run cancelled after its deploy step, the deployment is recorded, or a warning links to it, within the time GitHub allows, even if GitHub never answers the comment." GitHub Docs, "Workflow cancellation": the runner waits 7500 ms after SIGINT and 2500 ms after SIGTERM, then kills the process tree.',
    limits: LIMITS
  },
  check: checkLate,
  calibrations: [
    {
      name: 'waits for the comment until the runner kills the run',
      law: LAW_LATE,
      history: {
        constructed:
          'cancelled late and GitHub never answers the comment (pages)'
      },
      corrupt: observationAs('outcome', () => ({
        ok: false,
        tag: 'killed',
        message: ''
      }))
    },
    {
      name: 'gives up on the record with the comment',
      law: LAW_LATE,
      history: {
        constructed:
          'cancelled late and GitHub never answers the comment (preview)'
      },
      corrupt: observationAs('records', () => [])
    },
    {
      name: 'says nothing of a record GitHub never answered',
      law: LAW_LATE,
      history: {
        constructed:
          'cancelled late and GitHub never answers the record (pages)'
      },
      corrupt: observationAs('warnings', () => [])
    },
    {
      name: 'marks a deploy that succeeded as an error',
      law: LAW_LATE,
      history: {constructed: 'cancelled while the comment is sent (pages)'},
      corrupt: observationAs('records', (records: Seen['records']) =>
        records.map(record => ({
          ...record,
          status: record.status.replace('SUCCESS', 'ERROR')
        }))
      )
    }
  ]
})
