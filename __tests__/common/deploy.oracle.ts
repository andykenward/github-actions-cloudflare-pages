/**
 * This oracle owns which pull request a deploy comments on, what the comment
 * says, and what the GitHub Deployment records of it, checked on what
 * `runDeploy` sends to GitHub. It also owns the refusal of a run whose commit
 * is in a fork. It owns `src/common/deploy.ts`,
 * `src/common/github/comment.ts` and, with `context.oracle.ts`, the event
 * fields they read in `src/common/github/workflow-event/types.ts`.
 *
 * ```ts
 * runDeploy({deploy, pullRequestNumber: undefined, …})
 * // → fails before `deploy` starts, when a fork's pull request started the run
 * // → comments on nothing, with a notice, when only a fork's `main` has a pull request for a dispatch of `main`
 * // → comments on #12, when workflow_run lists this repository's #12 and a #1 that is in someone's fork
 * // → posts the URLs and the end of the output, when wrangler wrote 10 MB
 * // → warns, and records the deployment with no comment id, when GitHub refuses the comment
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
 * is in, this one, a fork, or one that is gone. The candidates: the pull
 * requests of this repository that the run's row of the README's table names,
 * with what that row does when there are none or several. The room: GitHub
 * takes a comment of at most 65,536 characters, and the detail lines come
 * first.
 *
 * The laws. Forks are refused: for every `pull_request` or `workflow_run` run
 * whose head is in another repository, or in none, the deploy fails before
 * its deploy step starts, saying so, whatever `pr-number` says (Decision by
 * Andy Kenward (GitHub andykenward), 2026-12-22: fork pull requests are not
 * supported, because their code would run with the Cloudflare token). Right
 * pull request: for every other run, the comment goes to the candidate the
 * table names ("Which pull request gets the comment", README.md) and to
 * nothing else; with none, a `pr-number` or a pull request's `workflow_run`
 * fails the step and stops the upload, a dispatch logs a notice, and the
 * others only say so in the step log. A dispatch of a tag has no candidates, and a
 * `workflow_run` that a push started deploys without a comment when it has
 * none (Decision by Andy Kenward, 2026-12-22). A lookup GitHub refuses fails
 * the step. The comment arrives: every comment fits the limit and has every
 * detail line, both URLs among them. Output shown as is: the comment shows
 * wrangler's output unchanged in one code block that nothing in it can close,
 * or not at all when `wrangler-comment-output` is `false`; one that doesn't
 * fit keeps as much of its end as does, never half a character, under a line
 * that says it was cut. The record matches the comment: every deploy that
 * succeeds records one GitHub Deployment, holding the posted comment's id, or
 * none when GitHub refused it, which only warns ("If posting the comment
 * fails, the step warns and carries on", README.md).
 *
 * How the oracle knows. A history is this repository's pull requests, those
 * of others that merge its branches, a run, the inputs, wrangler's output and
 * how GitHub answers. The stand-in GitHub runs the real queries against a
 * small schema, so a field production doesn't ask for isn't there to read,
 * and it refuses a comment over the limit as GitHub does. The driver writes
 * the event file a runner would, and its deploy step uploads until every
 * request has been answered, so a failed lookup finds it unfinished. The
 * model reads the head and the candidates off the history, never off the
 * event file. The check reads the code block by CommonMark's rules, and
 * tries one more character to see that a cut one was full.
 *
 * Limits. The limit is counted in UTF-16 units; GitHub's own message says
 * "characters", so a comment full of emoji may be cut earlier than GitHub
 * needs. A dispatch looks at the first 100 open pull requests on its branch
 * name, forks' included. A `workflow_run` that neither a push nor a pull
 * request started fails with no candidates, as one a pull request started
 * does. The GitHub Environment always exists here, and GitHub always accepts
 * the deployment.
 */

import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'

import {info, notice, warning} from '@actions/core'
import {differs, oracleProperty, pass, violation} from '@tanstack/oracles'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import fc from 'fast-check'
import {buildSchema, graphql, GraphQLError} from 'graphql'
import {afterAll, vi} from 'vitest'

import type {Deployment} from '@/common/deployment.js'

import {errorMessage} from '@/common/errors.js'

vi.mock(import('@actions/core'))

const LAW_FORK = 'deploy-comment/forks refused'
const LAW_TARGET = 'deploy-comment/right pull request'
const LAW_ARRIVES = 'deploy-comment/comment arrives'
const LAW_OUTPUT = 'deploy-comment/output as is'
const LAW_RECORD = 'deploy-comment/record matches comment'

// --- Histories ---------------------------------------------------------------

/** Where a commit is: this repository, a fork, or a repository since deleted. */
type Head = 'own' | 'fork' | 'gone'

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
  /** How GitHub answers a pull request lookup. */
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
  output: Output
  commentOutput: boolean
  product: 'pages' | 'workers'
  /** Whether this repository is itself a fork of another. */
  ownIsFork: boolean
}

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
      from: fc.constantFrom('own', 'own', 'fork', 'gone'),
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
      by: fc.constantFrom('push', 'pull_request', 'schedule'),
      from: fc.constantFrom('own', 'own', 'own', 'fork', 'gone'),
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
    {maxLength: 4}
  ),
  crowd: fc.constantFrom(0, 0, 1, 96),
  foreign: fc.array(
    fc.record({
      number: fc.integer({min: 1, max: 5}),
      branch,
      current: fc.boolean()
    }),
    {maxLength: 2}
  ),
  nullEntry: fc.boolean(),
  pullRequestNumber: fc.constantFrom(undefined, undefined, undefined, 1, 2, 9),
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
  product: fc.constantFrom('pages', 'workers'),
  ownIsFork: fc.boolean()
})

// --- The world a history describes -------------------------------------------

const HEAD_SHA = 'a'.repeat(40)
const MOVED_SHA = 'b'.repeat(40)
/** The default branch's tip, which `GITHUB_SHA` names on a `workflow_run`. */
const TIP_SHA = 'c'.repeat(40)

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
  workers: {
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
    `**Built with commit:** ${HEAD_SHA}`,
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
  | {is: 'failure'; naming: string}
  | {is: 'none'; notice: string | undefined}
  | {is: 'pull request'; id: string}

type Expected = {
  target: Target
  details: ReadonlyArray<string>
  output: string | undefined
  /** Whether a comment with all of `output` is within the limit. */
  outputFits: boolean
  /** Whether GitHub posts the comment, refuses it, or answers without an id. */
  comment: 'posted' | 'refused' | 'no id' | undefined
  reach: ReadonlyArray<string>
}

/** The reasons the stand-in GitHub gives for a refused or broken request. */
const REFUSAL = 'API rate limit exceeded'
const BREAKAGE = '502'

/** A row of the README's table: who may get the comment, and what else happens. */
type Row = {
  candidates: ReadonlyArray<string>
  none: Target
  several: Target | 'the first'
  /** Whether finding the candidate's id takes a request to GitHub. */
  asks: 'by number' | 'by branch' | undefined
}

const quiet: Target = {is: 'none', notice: undefined}

const NO_MATCH =
  'No pull request found in workflow_run event matching head branch and sha'
const SEVERAL_MATCHES =
  'Multiple pull requests found in workflow_run event matching head branch and sha'

const rowOf = ({run: event, pulls, pullRequestNumber}: History): Row => {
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
        naming: `No pull request node id found for pr-number input: ${pullRequestNumber}`
      },
      several: 'the first',
      asks: 'by number'
    }
  }
  const headed = (name: string) =>
    numbered.filter(
      pull => pull.open && pull.from === 'own' && pull.branch === name
    )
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
      return {
        candidates: isBranch ? headed(event.name).map(({id}) => id) : [],
        none: {is: 'none', notice: event.name},
        several: 'the first',
        asks: isBranch ? 'by branch' : undefined
      }
    }
    case 'workflow_run': {
      return {
        candidates: headed(event.branch)
          .filter(pull => pull.current)
          .map(({id}) => id),
        none: event.by === 'push' ? quiet : {is: 'failure', naming: NO_MATCH},
        several: {is: 'failure', naming: SEVERAL_MATCHES},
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

const targetOf = (history: History): Target => {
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
    return {is: 'failure', naming: BREAKAGE}
  }
  if (looksUp && lookup.startsWith('refuses')) {
    return {is: 'failure', naming: REFUSAL}
  }
  if (looksUp && lookup !== 'answers') {
    return event.kind === 'workflow_run' && pullRequestNumber === undefined
      ? {is: 'failure', naming: 'workflow_run'}
      : none
  }
  if (first === undefined) {
    return none
  }
  return candidates.length > 1 && several !== 'the first'
    ? several
    : {is: 'pull request', id: first}
}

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

/** The states a history entered, named once for the laws' histories. */
const reachOf = (
  history: History,
  target: Target,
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
  const states: Record<string, boolean> = {
    'a fork started a workflow_run':
      event.kind === 'workflow_run' && event.from === 'fork',
    "a fork's pull request":
      event.kind === 'pull_request' && event.from === 'fork',
    'a head whose repository is gone': 'from' in event && event.from === 'gone',
    'a fork with pr-number set':
      isForeignHead(history) && pullRequestNumber !== undefined,
    'an own pull request in a repository that is a fork':
      event.kind === 'pull_request' &&
      event.from === 'own' &&
      history.ownIsFork,
    'a dispatch whose branch only a fork heads':
      byBranch && target.is === 'none' && crowd > 0,
    'a dispatch with many fork pull requests before its own':
      byBranch && commented && crowd > 90,
    'a dispatched tag named like a headed branch':
      event.kind === 'workflow_dispatch' &&
      event.refType === 'tags' &&
      pullRequestNumber === undefined &&
      pulls.some(
        pull => pull.open && pull.from === 'own' && pull.branch === event.name
      ),
    'a workflow_run that lists only a pull request in a fork':
      byEvent &&
      !commented &&
      foreign.some(entry => entry.current && entry.branch === event.branch),
    'a workflow_run that lists its own and one in a fork':
      byEvent &&
      commented &&
      foreign.some(entry => entry.current && entry.branch === event.branch),
    'a workflow_run with several of its own':
      target.is === 'failure' && target.naming === SEVERAL_MATCHES,
    'a push started a workflow_run with none':
      byEvent && event.by === 'push' && target.is === 'none',
    'a pull request started a workflow_run with none':
      byEvent &&
      event.by === 'pull_request' &&
      target.is === 'failure' &&
      target.naming === NO_MATCH,
    'a closed pull request':
      event.kind === 'pull_request' &&
      event.action === 'closed' &&
      target.is === 'none',
    'pr-number names no pull request':
      target.is === 'failure' && target.naming.includes('pr-number'),
    'a refused lookup': target.is === 'failure' && target.naming === REFUSAL,
    'a lookup answered without pull requests':
      lookup.startsWith('has no') &&
      !isForeignHead(history) &&
      (byBranch ||
        (pullRequestNumber !== undefined && target.is === 'failure')),
    'a dispatch whose list has a null':
      byBranch && commented && history.nullEntry,
    'an unsupported event': target.is === 'unsupported',
    'a comment with output that just fits':
      commented &&
      outputFits &&
      history.commentOutput &&
      history.output.size === 'long',
    'a comment with output that is cut':
      commented && !outputFits && history.commentOutput,
    'a comment without its output': commented && !history.commentOutput,
    'a refused comment': commented && COMMENTS[history.answer] === 'refused',
    'a comment posted without an id':
      commented && COMMENTS[history.answer] === 'no id'
  }
  return Object.keys(states).filter(state => states[state])
}

const model = (history: History): Expected => {
  const target = targetOf(history)
  const output = outputOf(history)
  const outputFits =
    beforeBlock(history).length + blockLength(output) <= COMMENT_LIMIT
  return {
    target,
    details: detailLines(history),
    output: history.commentOutput ? output : undefined,
    outputFits,
    comment:
      target.is === 'pull request' ? COMMENTS[history.answer] : undefined,
    reach: reachOf(history, target, outputFits)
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
  enum DeploymentStatusState { SUCCESS INACTIVE }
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
  type Ref { id: ID! }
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

type Sent = {
  comments: Array<{subject: string; body: string}>
  records: Array<string>
  inFlight: number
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

/** Whether a lookup is answered without the pull requests it asked for. */
const isBare = ({lookup}: History) => lookup.startsWith('has no')

/**
 * What is left of a request's `data`. The fields are nullable in GitHub's
 * schema, all the way up, so an answer may stop at any of them.
 */
const dataLeft = (
  {lookup, answer}: History,
  query: string,
  data: unknown
): unknown => {
  if (query.includes('addComment')) {
    return answer === 'no data' ? undefined : data
  }
  if (!/\bpullRequests?\(/u.test(query)) {
    return data
  }
  if (lookup === 'has no data') {
    return
  }
  return lookup === 'has no repository' ? {repository: undefined} : data
}

const resolvers = (history: History, sent: Sent) => {
  const nodes = pullNodes(history)
  return {
    repository: ({owner, name}: {owner: string; name: string}) => {
      if (`${owner}/${name}` !== 'o/r') {
        throw refusal('NOT_FOUND', `no repository ${owner}/${name}`)
      }
      return {
        id: 'R_own',
        environment: {id: 'EN_1', name: 'preview'},
        ref: {id: 'REF_1'},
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
              : [
                  ...(history.nullEntry ? [undefined] : []),
                  ...listed.slice(0, history.nullEntry ? first - 1 : first)
                ],
            totalCount: listed.length,
            pageInfo: {hasNextPage: listed.length > first, endCursor: 'end'}
          }
        }
      }
    },
    addComment: ({input}: {input: {subjectId: string; body: string}}) => {
      sent.comments.push({subject: input.subjectId, body: input.body})
      switch (history.answer) {
        case 'breaks':
        case 'offline': {
          throw new ConnectionBroken()
        }
        case 'refused': {
          throw refusal('RATE_LIMITED', REFUSAL)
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
    createDeployment: ({input}: {input: {payload: string}}) => {
      sent.records.push(input.payload)
      return {deployment: {id: 'DE_1'}}
    },
    createDeploymentStatus: () => ({clientMutationId: 'status'})
  }
}

/** Answers one GraphQL request as GitHub would, by the history. */
const gitHubFetch =
  (history: History, sent: Sent) =>
  async (_url: unknown, init?: {body?: unknown}): Promise<Response> => {
    sent.inFlight += 1
    try {
      const {query, variables} = JSON.parse(String(init?.body)) as {
        query: string
        variables: Record<string, unknown>
      }
      const {data, errors} = await graphql({
        schema: SCHEMA,
        source: query,
        rootValue: resolvers(history, sent),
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
        reasons.some(({type}) => type === 'NOT_FOUND')
      ) {
        reasons.push({type: 'RATE_LIMITED', path: undefined, message: REFUSAL})
      }
      return Response.json({
        data: dataLeft(history, query, data),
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

const OWN_ID = 1
const FORK_ID = 2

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
    case 'gone': {
      return JSON.parse('null') as null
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

/** The event file GitHub writes for the run, and the variables beside it. */
const eventOf = (history: History) => {
  const {run: event, pulls, foreign, nullEntry, ownIsFork} = history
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
              repo: headRepository(event.from, ownIsFork)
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
            head_repository: headRepository(event.from, ownIsFork),
            pull_requests: [
              ...(nullEntry ? [JSON.parse('null') as null] : []),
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
      repository: {
        id: OWN_ID,
        node_id: 'R_own',
        full_name: 'o/r',
        fork: history.ownIsFork
      }
    })
  )
  vi.stubEnv('GITHUB_EVENT_NAME', history.run.kind)
  vi.stubEnv('GITHUB_EVENT_PATH', EVENT_FILE)
  vi.stubEnv('GITHUB_REPOSITORY', 'o/r')
  vi.stubEnv('GITHUB_REF_NAME', refName)
  vi.stubEnv(
    'GITHUB_SHA',
    history.run.kind === 'workflow_run' ? TIP_SHA : HEAD_SHA
  )
}

/** Turns with nothing in flight after which GitHub has nothing left to answer. */
const QUIET_TURNS = 5
const TURN_COUNT_MAX = 1000

const turn = () =>
  new Promise<void>(resolve => {
    setImmediate(resolve)
  })

type Upload = 'not started' | 'stopped' | 'finished'

/** An upload that lasts until every request the deploy sent has been answered. */
const uploading = (sent: Sent, upload: {state: Upload}) =>
  Effect.promise(async signal => {
    upload.state = 'stopped'
    let quietTurns = 0
    for (
      let index = 0;
      index < TURN_COUNT_MAX && quietTurns < QUIET_TURNS && !signal.aborted;
      index++
    ) {
      await turn()
      quietTurns = sent.inFlight === 0 ? quietTurns + 1 : 0
    }
    if (!signal.aborted) {
      upload.state = 'finished'
    }
  })

type Outcome = {ok: true} | {ok: false; tag: string; message: string}

const outcomeOf = (exit: Exit.Exit<unknown, unknown>): Outcome => {
  if (Exit.isSuccess(exit)) {
    return {ok: true}
  }
  const failure = exit.cause.reasons.find(Cause.isFailReason)
  return failure
    ? {ok: false, tag: 'failure', message: errorMessage(failure.error)}
    : {ok: false, tag: 'defect', message: Cause.pretty(exit.cause)}
}

const logged = (log: typeof info | typeof notice) =>
  vi.mocked(log).mock.calls.map(([message]) => String(message))

/** The comment id a payload records, or `undefined`. */
const recordedId = (payload: string) =>
  (JSON.parse(payload) as {commentId?: string}).commentId

/** Loaded per history, so a module that fails to load is observed. */
const loadDeploy = async () => {
  try {
    const {runDeploy} = await import('@/common/deploy.js')
    const {CommonLayer} = await import('@/common/layer.js')
    return {runDeploy, CommonLayer}
  } catch (error) {
    return {error: String(error)}
  }
}

const driver = async (
  history: History,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const loaded = await loadDeploy()
  const sent: Sent = {comments: [], records: [], inFlight: 0}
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
        : outcomeOf(
            await Effect.runPromiseExit(
              // Suspended, so a call that throws is observed as a defect.
              Effect.suspend(() =>
                loaded.runDeploy({
                  deploy: uploading(sent, upload).pipe(
                    Effect.as({
                      deployment: DEPLOYMENTS[history.product],
                      wranglerOutput: outputOf(history)
                    })
                  ),
                  gitHubEnvironment: 'preview',
                  pullRequestNumber: history.pullRequestNumber,
                  wranglerCommentOutput: history.commentOutput
                })
              ).pipe(Effect.provide(loaded.CommonLayer))
            )
          )
  } finally {
    vi.unstubAllGlobals()
  }
  observe('upload', upload.state)
  observe('outcome', outcome)
  observe('comments', sent.comments)
  observe(
    'records',
    sent.records.map(payload => recordedId(payload) ?? 'no comment')
  )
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
  records: ReadonlyArray<string>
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

/** A run that deploys nothing: it failed for `reason` and sent nothing on. */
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
  return (
    differs('comments', law, comments, []) ??
    differs('records', law, records, []) ??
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

const checkTarget: Check = (history, trace, {target}) => {
  const seen = seenIn(trace)
  switch (target.is) {
    case 'refused': {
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
        message => message.includes(target.naming),
        ['not started', 'stopped']
      )
    }
    default: {
      const owed = target.is === 'pull request' ? [target.id] : []
      return (
        differs('outcome', LAW_TARGET, seen.outcome, {ok: true}) ??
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
 * and the text in it. A block opens with a fence and closes at the first line
 * that is only a fence at least as long, indented by at most three spaces. The
 * line ending before it is one character, so a `\r` the output ends with is
 * the output's.
 */
const readSection = (section: string) => {
  const opening = /(?:^|\n)(`{3,})\n/u.exec(section)
  const fence = opening?.[1]
  if (!opening || fence === undefined) {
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
    before: section.slice(0, start - fence.length - 1),
    text: rest.slice(0, closing.index),
    after: rest.slice(closing.index + closing[0].length)
  }
}

const outputViolation = (difference: string) =>
  violation('comments', difference, LAW_OUTPUT)

const isHigh = (unit: string | undefined) =>
  /^[\uD800-\uDBFF]$/.test(unit ?? '')
const isLow = (unit: string | undefined) => /^[\uDC00-\uDFFF]$/.test(unit ?? '')

/** A cut output: its end, whole characters only, and as much as there is room for. */
const checkCut = (
  output: string,
  text: string,
  before: string,
  room: number
) => {
  if (!/\bcut\b/u.test(before)) {
    return outputViolation('nothing says the output was cut')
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
  const {details, output, outputFits} = expected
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
  if (!outputFits) {
    const {before, text} = read
    return checkCut(
      output,
      text,
      before,
      COMMENT_LIMIT - detailLength - before.length
    )
  }
  return (
    differs('comments', LAW_OUTPUT, read.text, output) ??
    differs('comments', LAW_OUTPUT, read.before, heading) ??
    pass
  )
}

const checkRecord: Check = (_history, trace, {target, comment}) => {
  if (target.is !== 'none' && target.is !== 'pull request') {
    return pass
  }
  const {outcome, records, warnings} = seenIn(trace)
  const verdict =
    differs('outcome', LAW_RECORD, outcome, {ok: true}) ??
    differs('records', LAW_RECORD, records, [
      comment === 'posted' ? COMMENT_ID : 'no comment'
    ])
  if (verdict || comment === 'no id') {
    return verdict ?? pass
  }
  const owed = comment === 'refused' ? 1 : 0
  return warnings.length === owed &&
    warnings.every(message =>
      [REFUSAL, BREAKAGE, 'fetch failed'].some(why => message.includes(why))
    )
    ? pass
    : violation(
        'warnings',
        'a refused comment owes one warning with its reason, and nothing else does',
        LAW_RECORD,
        {actual: warnings, expected: owed}
      )
}

// --- Properties --------------------------------------------------------------

const base = (overrides: Partial<History> = {}): History => ({
  run: {kind: 'pull_request', from: 'own', action: 'opened'},
  pulls: [],
  crowd: 0,
  foreign: [],
  nullEntry: false,
  pullRequestNumber: undefined,
  lookup: 'answers',
  answer: 'posted',
  output: {size: 'short', text: ['x']},
  commentOutput: true,
  product: 'pages',
  ownIsFork: false,
  ...overrides
})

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

const constructed = [
  {
    name: "a fork's pull request opens",
    enters: ["a fork's pull request"],
    build: (): History =>
      base({run: {kind: 'pull_request', from: 'fork', action: 'opened'}})
  },
  {
    name: "a fork's pull request started a workflow_run, with pr-number",
    enters: ['a fork started a workflow_run', 'a fork with pr-number set'],
    build: (): History =>
      base({
        run: workflowRunOf('pull_request', 'fork'),
        pulls: [ownPull('dev')],
        pullRequestNumber: 1
      })
  },
  {
    name: 'the head repository was deleted',
    enters: ['a head whose repository is gone'],
    build: (): History => base({run: workflowRunOf('pull_request', 'gone')})
  },
  {
    name: 'an own pull request where this repository is a fork',
    enters: ['an own pull request in a repository that is a fork'],
    build: (): History => base({ownIsFork: true})
  },
  {
    name: "a dispatch of main, headed by a fork's main",
    enters: ['a dispatch whose branch only a fork heads'],
    build: (): History => base({run: dispatchOf('main'), crowd: 1})
  },
  {
    name: 'a dispatch of dev, with 96 from forks before its own',
    enters: ['a dispatch with many fork pull requests before its own'],
    build: (): History =>
      base({run: dispatchOf('dev'), crowd: 96, pulls: [ownPull('dev')]})
  },
  {
    name: 'a dispatch of tag v1, beside a branch v1',
    enters: ['a dispatched tag named like a headed branch'],
    build: (): History =>
      base({run: dispatchOf('v1', 'tags'), pulls: [ownPull('v1')]})
  },
  {
    name: "a workflow_run that lists only #1 of someone's fork",
    enters: ['a workflow_run that lists only a pull request in a fork'],
    build: (): History =>
      base({
        run: workflowRunOf('push'),
        pulls: [{...ownPull('main'), open: false}],
        foreign: [foreignPull(1)]
      })
  },
  {
    name: "a workflow_run that lists its own #1 and a fork's #5",
    enters: ['a workflow_run that lists its own and one in a fork'],
    build: (): History =>
      base({
        run: workflowRunOf('pull_request'),
        pulls: [ownPull('dev')],
        foreign: [foreignPull(5)]
      })
  },
  {
    name: 'a workflow_run with two of its own',
    enters: ['a workflow_run with several of its own'],
    build: (): History =>
      base({
        run: workflowRunOf('pull_request'),
        pulls: [ownPull('dev'), ownPull('dev')]
      })
  },
  {
    name: 'a push started a workflow_run, and no pull request',
    enters: ['a push started a workflow_run with none'],
    build: (): History => base({run: workflowRunOf('push')})
  },
  {
    name: 'a pull request started a workflow_run, and moved on',
    enters: ['a pull request started a workflow_run with none'],
    build: (): History =>
      base({
        run: workflowRunOf('pull_request'),
        pulls: [{...ownPull('dev'), current: false}]
      })
  },
  {
    name: 'a pull request closes',
    enters: ['a closed pull request'],
    build: (): History =>
      base({run: {kind: 'pull_request', from: 'own', action: 'closed'}})
  },
  {
    name: 'pr-number 9 of 1',
    enters: ['pr-number names no pull request'],
    build: (): History => base({pulls: [ownPull('dev')], pullRequestNumber: 9})
  },
  {
    name: 'GitHub refuses the lookup of pr-number 1',
    enters: ['a refused lookup'],
    build: (): History =>
      base({pulls: [ownPull('dev')], pullRequestNumber: 1, lookup: 'refuses'})
  },
  {
    name: 'a create event',
    enters: ['an unsupported event'],
    build: (): History => base({run: {kind: 'create', name: 'dev'}})
  },
  {
    name: 'the longest output that fits',
    enters: ['a comment with output that just fits'],
    build: (): History => base({output: longOutput('x', 0)})
  },
  {
    name: 'one character over',
    enters: ['a comment with output that is cut'],
    build: (): History => base({output: longOutput('x', 1)})
  },
  {
    name: 'a long output of emoji',
    enters: ['a comment with output that is cut'],
    build: (): History => base({output: longOutput('🌎', 200)})
  },
  {
    name: 'a long output of emoji, cut one unit later',
    enters: ['a comment with output that is cut'],
    build: (): History => base({output: longOutput('🌎', 200, ['x'])})
  },
  ...[[], ['x'], ['x', 'x']].map(tail => ({
    name: `a long output of emoji between letters, then ${tail.length} more`,
    enters: ['a comment with output that is cut'],
    build: (): History => base({output: longOutput('🌎x', 200, tail)})
  })),
  {
    name: 'a long output of the last one-unit character',
    enters: ['a comment with output that is cut'],
    build: (): History => base({output: longOutput('\uFFFF', 200)})
  },
  ...(['pr-number', 'dispatch'] as const).flatMap(kind =>
    (['has no nodes', 'has no repository', 'has no data'] as const).map(
      lookup => ({
        name: `the lookup of a ${kind} ${lookup}`,
        enters: ['a lookup answered without pull requests'],
        build: (): History =>
          base({
            run: dispatchOf('dev'),
            pulls: [ownPull('dev')],
            lookup,
            pullRequestNumber: kind === 'pr-number' ? 1 : undefined
          })
      })
    )
  ),
  {
    name: 'a dispatch whose list starts with a null',
    enters: ['a dispatch whose list has a null'],
    build: (): History =>
      base({run: dispatchOf('dev'), pulls: [ownPull('dev')], nullEntry: true})
  },
  {
    name: 'GitHub answers the comment with no data',
    enters: ['a comment posted without an id'],
    build: (): History => base({answer: 'no data'})
  },
  {
    name: 'a long output of backticks',
    enters: ['a comment with output that is cut'],
    build: (): History => base({output: longOutput('`', 5000)})
  },
  {
    name: 'wrangler-comment-output is false',
    enters: ['a comment without its output'],
    build: (): History => base({commentOutput: false})
  },
  {
    name: 'GitHub refuses the comment',
    enters: ['a refused comment'],
    build: (): History => base({answer: 'refused'})
  },
  {
    name: 'GitHub answers the comment with no id',
    enters: ['a comment posted without an id'],
    build: (): History => base({answer: 'no node'})
  }
]

const LIMITS =
  "The comment limit is counted in UTF-16 units, GitHub's message says characters. A dispatch looks at the first 100 open pull requests on its branch name, forks' included. A workflow_run that neither a push nor a pull request started fails with no candidates, as one a pull request started does. The GitHub Environment always exists, and GitHub always accepts the deployment. Whether a comment posted without an id warns is not checked."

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
      "For every other run, the comment goes to the one pull request of this repository its row names: pr-number's; a pull_request event's own, unless closed; the first open one headed by a dispatched branch of this repository; the one a workflow_run lists for its branch and commit; none on a push. With none, pr-number and a workflow_run fail the step and stop the upload, except that a workflow_run a push started deploys without a comment, and a dispatch, a tag's always, logs a notice; the step log says when there was none to comment on. Several for a workflow_run fail the step, as does a lookup GitHub refuses. Any other event fails before the deploy step starts.",
    authority: `README.md, "Which pull request gets the comment" and "How it works": "If either fails, the upload is stopped and the step fails straight away"; "Any other event fails the step"; __tests__/common/github/comment.test.ts, "should not comment on a closed pull request", for the log line. ${DECISION}: only this repository's pull requests count, a dispatched tag gets no comment, and a workflow_run that a push started deploys without one.`,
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
    authority: `README.md: "Comment the deployment URL on the pull request"; GitHub's refusal, "Body is too long (maximum is 65536 characters)". ${DECISION}.`,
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
      "For every output, the comment ends with it unchanged in one code block that nothing in it can close, or leaves it out when wrangler-comment-output is false; when it doesn't fit, the block holds as much of its end as does, never half a character, under a line that says it was cut.",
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
      corrupt: bodyAs(body => body.replace('```\n\uD83C', '```\n'))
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
    'src/common/github/workflow-event/types.ts'
  ],
  id: LAW_RECORD,
  law: {
    statement:
      "For every deploy that succeeds, one GitHub Deployment is recorded, holding the posted comment's id, or none when nothing was posted; a comment GitHub refuses only warns, once, with the reason.",
    authority: `README.md, "How it works": "If posting the comment fails, the step warns and carries on, so the deployment is still recorded"; delete/README.md, which finds the comment by that id. ${DECISION}.`,
    limits: LIMITS
  },
  check: checkRecord,
  calibrations: [
    {
      name: "loses the posted comment's id",
      law: LAW_RECORD,
      history: {constructed: 'the longest output that fits'},
      corrupt: observationAs('records', () => ['no comment'])
    },
    {
      name: 'hides that the comment was refused',
      law: LAW_RECORD,
      history: {constructed: 'GitHub refuses the comment'},
      corrupt: observationAs('warnings', () => [])
    }
  ]
})
