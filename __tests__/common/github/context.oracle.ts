/**
 * This oracle owns which branch, ref and commit a workflow run is about, as
 * `GitHubContext.layer` reads them from the runner's `GITHUB_*` variables and
 * event file, and the error it fails with when one is missing. It owns
 * `src/common/github/context.ts` and the event decoding in
 * `src/common/github/workflow-event/`.
 *
 * ```ts
 * // pull request #7 from feature/x into main, opened or merged
 * GitHubContext // → branch 'feature/x', ref 'feature/x', sha GITHUB_SHA
 * // push to tag v1.0.0
 * GitHubContext // → branch 'v1.0.0', ref 'refs/tags/v1.0.0'
 * // delete of feature/x, or a push that deletes it: the run is on main
 * GitHubContext // → branch 'feature/x', never 'main'
 * // workflow_run whose head is feature/x at abc…
 * GitHubContext // → branch 'feature/x', sha 'abc…'
 * // a release, a schedule, an issue comment
 * GitHubContext // → fails, naming what is missing
 * ```
 *
 * What does a run on `main` that is about another branch deploy, or delete?
 * GitHub runs a `delete`, a branch-deleting `push` and a `workflow_run` on the
 * default branch, so `GITHUB_REF_NAME` names `main`, while the branch the run
 * is about is in the event file. Reading the variable there deletes or
 * overwrites `main`'s deployments.
 *
 * Three parts decide every answer. The run: the event and the branch or tag
 * it is about, which is what a user means by "the branch". The runner: the
 * variables and event file GitHub writes for that run, as the "Events that
 * trigger workflows" table and the webhook payload docs describe them. The
 * gaps: what a local run (`pnpm run start`, `act`) or a broken file leaves out.
 *
 * The laws, for every run of `pull_request`, `push`, `create`, `delete`,
 * `workflow_dispatch` or `workflow_run` as GitHub writes it. Branch: `branch`
 * is the branch or tag the run is about: the pull request's head, the pushed,
 * created, deleted or dispatched ref's short name, the triggering run's
 * `head_branch` (action-runtime.md; README.md, "uses its head commit SHA and
 * branch"; delete/README.md, "the deployments of the deleted branch, read from
 * the event payload"). Ref: `ref` names that same branch, fully formed on a
 * `push` or `workflow_dispatch`, short or fully formed on the others
 * (`getGitHubContextRef`, context.ts). Commit: `sha` is the triggering run's
 * `head_sha` on `workflow_run`, `GITHUB_SHA` otherwise, and a value that is not
 * 40 lowercase hex digits fails naming it. Repository: `repo` is the two parts
 * of `GITHUB_REPOSITORY` and the payload's `repository.node_id`, the endpoints
 * are their variables or api.github.com, and with step debug on the debug lines
 * are the event name, the decoded payload (the event file's fields the action
 * reads) and the context without its event, a failure logging at most the first
 * two. Named failure: such a run builds a context for its event; any other
 * event, and any run missing a piece the context reads, fails with
 * `GitHubContextError` naming a piece that is missing. With several missing,
 * any of them may be named. The repository numbers that tell a fork's commit
 * from this repository's are such pieces (Decision by Andy Kenward (GitHub
 * andykenward), 2026-12-22): two missing ones would look equal. An empty
 * variable counts as unset, as a runner sets `GITHUB_HEAD_REF=''` on a push.
 * `code_scanning_alert` is not a workflow trigger, so it is one of the other
 * events.
 *
 * How the oracle knows: each history is a run described in those terms plus
 * a list of faults. The driver writes the variables and event file GitHub
 * would for the run, applies the faults, and builds the layer. The model reads
 * the expected branch off the run itself, never off the variables, and lists
 * the pieces the faults remove. The check compares the context, or the error,
 * and the debug lines.
 *
 * Limits: the decoded `event` is checked only for its name and, in the
 * debug lines, for holding nothing the event file lacks. A fork's pull
 * request from a branch named like the base repository's default branch is
 * about that name; refusing to deploy it is `deploy.oracle.ts`'s. What a
 * runner sets for a
 * branch-deleting push is taken from the docs ("reverts to the default
 * branch"), not seen in a run, and a tag-deleting push is assumed to be
 * written the same way. Endpoint variables
 * are unset, empty or a valid URL, never an invalid one. A short ref that
 * names both a branch and a tag is not resolved here: `checkEnvironment`
 * passes it to GitHub.
 */

import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {isDeepStrictEqual} from 'node:util'

import {debug, isDebug} from '@actions/core'
import {differs, oracleProperty, pass, violation} from '@tanstack/oracles'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import fc from 'fast-check'
import {afterAll, vi} from 'vitest'

import type {GitHubContext} from '@/common/github/context.js'

import {parseJson} from '@/common/json.js'
import {EVENT_NAMES} from '@/types/github/workflow-events.js'

vi.mock(import('@actions/core'))

// --- Histories ---------------------------------------------------------------

type RefType = 'branch' | 'tag'

/** The events the laws cover, apart from `pull_request` and `workflow_run`. */
type RefEvent = 'push' | 'create' | 'delete' | 'workflow_dispatch'

type Run =
  | {
      kind: 'pull_request'
      head: string
      number: number
      action: 'opened' | 'synchronize' | 'reopened' | 'closed'
      /** Only a closed pull request can be merged. */
      merged: boolean
      /** The branch it targets; `undefined` is the default branch. */
      base: string | undefined
    }
  | {kind: 'workflow_run'; headBranch: string; headSha: string}
  | {kind: RefEvent; refType: RefType; name: string; deleted: boolean}
  | {kind: 'other'; eventName: string}

const FAULTS = [
  'event name unset',
  'event path unset',
  'event file missing',
  'event file not JSON',
  'payload object missing',
  'listed pull request has no base',
  'fork check field missing',
  'repository malformed',
  'node id missing',
  'GITHUB_SHA malformed',
  'head_sha malformed',
  'ref name missing',
  'pushed ref has no name',
  'payload ref missing',
  'head ref unset',
  'pull request head empty'
] as const
type Fault = (typeof FAULTS)[number]

interface History {
  run: Run
  defaultBranch: string
  /** `GITHUB_SHA`: the run's commit, or the default branch's tip. */
  sha: string
  owner: string
  repo: string
  nodeId: string
  /** `undefined` is unset. */
  graphqlUrl: string | undefined
  apiUrl: string | undefined
  /** How a runner leaves a variable it doesn't set: `''`, or unset locally. */
  unsetAsEmpty: boolean
  debug: boolean
  faults: ReadonlyArray<Fault> | undefined
  /** Picks the malformed value a fault writes. */
  variant: number
}

/**
 * Events GitHub can trigger a workflow with that have no webhook of their
 * own, so they are not in `EVENT_NAMES`.
 */
const ACTIONS_ONLY = [
  'schedule',
  'pull_request_target',
  'image_version'
] as const

const COVERED = new Set<string>([
  'pull_request',
  'workflow_run',
  'push',
  'create',
  'delete',
  'workflow_dispatch'
])
const OTHER_EVENTS = [
  ...EVENT_NAMES.filter(name => !COVERED.has(name)),
  ...ACTIONS_ONLY
]

// A ref name: up to three segments, with unicode, astral characters, a
// leading `-`, and the segments `refs`, `heads` and `tags`, so a branch named
// `refs/heads/x` is generated.
const CHARS = [
  ...'abcdefghijklmnopqrstuvwxyz',
  'Z',
  '0',
  '1',
  '9',
  '.',
  '_',
  '-',
  'ü',
  '漢',
  '😀'
]
const segment = fc.oneof(
  fc.constantFrom('refs', 'heads', 'tags', 'main'),
  fc.string({unit: fc.constantFrom(...CHARS), minLength: 1, maxLength: 10})
)
// fast-check's map takes its inverse second, not a thisArg.
const refName = fc.array(segment, {minLength: 1, maxLength: 3}).map(
  // oxlint-disable-next-line unicorn/no-array-method-this-argument
  parts => parts.join('/'),
  value => {
    if (typeof value !== 'string') {
      throw new TypeError('not a ref name')
    }
    return value.split('/')
  }
)
const sha = fc.string({
  unit: fc.constantFrom(...'0123456789abcdef'),
  minLength: 40,
  maxLength: 40
})
const refType = fc.constantFrom<RefType>('branch', 'tag')
const refEvent = (kind: RefEvent) =>
  fc.record({
    kind: fc.constant(kind),
    refType,
    name: refName,
    deleted: kind === 'push' ? fc.boolean() : fc.constant(false)
  })

const run: fc.Arbitrary<Run> = fc.oneof(
  fc.record({
    kind: fc.constant('pull_request' as const),
    head: refName,
    number: fc.integer({min: 1, max: 99_999}),
    action: fc.constantFrom(
      'opened' as const,
      'synchronize' as const,
      'reopened' as const,
      'closed' as const
    ),
    merged: fc.boolean(),
    base: fc.option(refName, {nil: undefined})
  }),
  fc.record({
    kind: fc.constant('workflow_run' as const),
    headBranch: refName,
    headSha: sha
  }),
  refEvent('push'),
  refEvent('create'),
  refEvent('delete'),
  refEvent('workflow_dispatch'),
  fc.record({
    kind: fc.constant('other' as const),
    eventName: fc.constantFrom(...OTHER_EVENTS)
  })
)

const word = fc.string({
  unit: fc.constantFrom(
    ...'abcdefghijklmnopqrstuvwxyz',
    'Z',
    '0',
    '-',
    '_',
    '.'
  ),
  minLength: 1,
  maxLength: 6
})

const arbitrary: fc.Arbitrary<History> = fc.record({
  run,
  defaultBranch: fc.constantFrom('main', 'master', 'trunk'),
  sha,
  owner: word,
  repo: word,
  nodeId: fc.constantFrom('R_kgDOJn0nrA', 'MDEwOlJlcG9zaXRvcnkxODY4NTMwMDI='),
  graphqlUrl: fc.constantFrom(
    undefined,
    '',
    'https://ghe.example.com/api/graphql'
  ),
  apiUrl: fc.constantFrom(undefined, '', 'https://ghe.example.com/api/v3'),
  unsetAsEmpty: fc.boolean(),
  debug: fc.boolean(),
  faults: fc.option(
    fc.uniqueArray(fc.constantFrom(...FAULTS), {minLength: 1, maxLength: 3}),
    {nil: undefined, freq: 2}
  ),
  variant: fc.nat(5)
})

// --- Model -------------------------------------------------------------------

/** What the context reads, each named by a failure that leaves it out. */
type Piece =
  | 'event name'
  | 'event file'
  | 'payload'
  | 'repository'
  | 'node id'
  | 'branch'
  | 'commit'
  | 'ref'

type Expected =
  | {
      ok: true
      eventName: string
      branch: string
      /** L1: whether branch names a tag. */
      tag: boolean
      /** L2: the fully formed prefix of a ref naming the branch or tag. */
      refPrefix: string
      /** L2: a push's and a dispatch's ref is fully formed. */
      fullRefOnly: boolean
      sha: string
      repo: {owner: string; repo: string; node_id: string}
      graphqlEndpoint: string
      apiUrl: string
      debug: boolean
      log: EventLog
      reach: ReadonlyArray<string>
    }
  | {
      ok: false
      missing: ReadonlyArray<Piece>
      /** The malformed commit, which its failure quotes. */
      badSha: string
      eventName: string
      debug: boolean
      log: EventLog
      reach: ReadonlyArray<string>
    }

/**
 * L4: what the event debug lines may hold. `decodes` is false when the event
 * file or its name is broken, or the event is Actions-only, so no event is
 * there to log; `written` is the event file's payload.
 */
interface EventLog {
  decodes: boolean
  written: unknown
}

const eventNameOf = (run: Run): string =>
  run.kind === 'other' ? run.eventName : run.kind

const isMerged = (run: Run) =>
  run.kind === 'pull_request' && run.action === 'closed' && run.merged

const isActionsOnly = (eventName: string) =>
  (ACTIONS_ONLY as ReadonlyArray<string>).includes(eventName)

/** Whether the run's commit may be in another repository. */
const hasHead = (run: Run) =>
  run.kind === 'pull_request' || run.kind === 'workflow_run'

/** A fault changes only the runs it can apply to. */
const applies = (fault: Fault, run: Run): boolean => {
  switch (fault) {
    case 'payload object missing':
    case 'fork check field missing': {
      return hasHead(run)
    }
    case 'listed pull request has no base':
    case 'head_sha malformed': {
      return run.kind === 'workflow_run'
    }
    case 'pushed ref has no name': {
      return run.kind === 'push'
    }
    case 'payload ref missing': {
      return 'refType' in run
    }
    case 'head ref unset':
    case 'pull request head empty': {
      return run.kind === 'pull_request'
    }
    default: {
      return true
    }
  }
}

const faultsOf = (history: History): ReadonlyArray<Fault> =>
  (history.faults ?? []).filter(fault => applies(fault, history.run))

/** The malformed values a commit fault writes: none is a full commit sha. */
const badShaOf = (history: History): string =>
  [
    '',
    'mock-github-sha',
    history.sha.toUpperCase().replace(/^[0-9]/, 'A'),
    history.sha.slice(1),
    `${history.sha}0`
  ][history.variant] ?? ''

/** What the payload has instead of the repository's node id. */
const nodeIdFault = (history: History) =>
  (['no repository', 'an empty one', 'a number'] as const)[history.variant % 3]

/**
 * The field a `fork check field missing` fault leaves out. Without a number,
 * a fork can't be told from this repository; without the starting event, a
 * push can't be told from a pull request.
 */
const forkCheckFault = (history: History) => {
  const fields = ['own number', 'head number', 'starting event'] as const
  return history.run.kind === 'workflow_run'
    ? fields[history.variant % 3]
    : fields[history.variant % 2]
}

/** The pieces the run's faults leave out, and the one its event never has. */
const missingOf = (history: History): ReadonlyArray<Piece> => {
  const missing = new Set<Piece>()
  const {run} = history
  const faults = faultsOf(history)
  if (run.kind === 'other') {
    // The run is about no branch the laws know: naming the event, the branch
    // or the ref all tell the user why.
    missing.add('event name')
    missing.add('branch')
    missing.add('ref')
  }
  for (const fault of faults) {
    switch (fault) {
      case 'event name unset': {
        missing.add('event name')
        break
      }
      case 'event path unset':
      case 'event file missing':
      case 'event file not JSON': {
        missing.add('event file')
        break
      }
      case 'payload object missing':
      case 'fork check field missing':
      case 'listed pull request has no base': {
        missing.add('payload')
        break
      }
      case 'repository malformed': {
        missing.add('repository')
        break
      }
      case 'node id missing': {
        missing.add('node id')
        // These events' payloads need the repository itself, for its number.
        if (hasHead(run) && nodeIdFault(history) === 'no repository') {
          missing.add('payload')
        }
        break
      }
      case 'GITHUB_SHA malformed': {
        // A workflow_run's commit is the payload's, so the variable is unread.
        if (run.kind !== 'workflow_run') {
          missing.add('commit')
        }
        break
      }
      case 'head_sha malformed': {
        missing.add('commit')
        break
      }
      case 'payload ref missing': {
        // The variables still name a created or dispatched ref.
        if (run.kind === 'push' || run.kind === 'delete') {
          missing.add('branch')
        }
        missing.add('ref')
        break
      }
      case 'ref name missing':
      case 'pushed ref has no name': {
        missing.add('branch')
        missing.add('ref')
        break
      }
      case 'head ref unset': {
        break
      }
      case 'pull request head empty': {
        // The payload is where the head is named; GITHUB_HEAD_REF is a copy.
        missing.add('branch')
        missing.add('ref')
        break
      }
    }
  }
  return [...missing]
}

/** L1: the branch or tag the run is about, from the run itself. */
const branchOf = (run: Run): string | undefined => {
  switch (run.kind) {
    case 'pull_request': {
      return run.head
    }
    case 'workflow_run': {
      return run.headBranch
    }
    case 'other': {
      return undefined
    }
    default: {
      return run.name
    }
  }
}

/** L2: a fully formed ref names a branch under refs/heads/, a tag under refs/tags/. */
const refPrefixOf = (run: Run): string =>
  'refType' in run && run.refType === 'tag' ? 'refs/tags/' : 'refs/heads/'

const reachOf = (history: History, missing: ReadonlyArray<Piece>) => {
  const {run} = history
  const faults = faultsOf(history)
  return [
    isMerged(run) ? 'a merged pull request' : undefined,
    run.kind === 'push' && run.deleted ? 'a push deletes a ref' : undefined,
    'refType' in run && run.refType === 'tag' ? 'a tag' : undefined,
    run.kind === 'delete' ? 'a delete' : undefined,
    run.kind === 'workflow_run' ? 'a workflow_run' : undefined,
    run.kind === 'other' && isActionsOnly(run.eventName)
      ? 'an Actions-only event'
      : undefined,
    run.kind === 'other' && !isActionsOnly(run.eventName)
      ? 'another webhook event'
      : undefined,
    run.kind === 'other' && run.eventName === 'code_scanning_alert'
      ? 'a code scanning alert'
      : undefined,
    faults.includes('head ref unset') && missing.length === 0
      ? 'a local pull_request run'
      : undefined,
    faults.includes('node id missing') && nodeIdFault(history) === 'a number'
      ? 'a node id of another type'
      : undefined,
    faults.includes('listed pull request has no base')
      ? 'a listed pull request with no base repository'
      : undefined,
    faults.includes('fork check field missing')
      ? `a payload with no ${forkCheckFault(history)}`
      : undefined,
    faults.length > 1 && missing.length > 1
      ? 'several faults, several pieces missing'
      : undefined,
    missing.length === 1 && missing[0] === 'commit'
      ? 'only the commit malformed'
      : undefined,
    /^refs\/(?:heads|tags)\//.test(branchOf(run) ?? '')
      ? 'a name that starts like a ref'
      : undefined,
    faults.includes('pushed ref has no name')
      ? 'a pushed ref with no name'
      : undefined,
    faults.includes('payload ref missing') && missing.length === 1
      ? 'a payload with no ref'
      : undefined,
    isMerged(run) && run.kind === 'pull_request' && run.base !== undefined
      ? 'merged into another branch'
      : undefined,
    history.debug ? 'step debug on' : undefined,
    history.faults?.includes('repository malformed') && history.variant === 5
      ? 'GITHUB_REPOSITORY unset'
      : undefined,
    faults.includes('head ref unset') &&
    faults.includes('pull request head empty')
      ? 'no head anywhere'
      : undefined,
    history.graphqlUrl === '' || history.apiUrl === ''
      ? 'an empty endpoint variable'
      : undefined
  ].filter(state => state !== undefined)
}

const UNDECODABLE = new Set<Fault>([
  'event name unset',
  'event path unset',
  'event file missing',
  'event file not JSON',
  'payload object missing'
])

const eventLogOf = (history: History): EventLog => {
  const {run} = history
  const decodes =
    !faultsOf(history).some(fault => UNDECODABLE.has(fault)) &&
    !(run.kind === 'other' && isActionsOnly(run.eventName))
  // Recomputed, not read from the driver: staging is a pure function of the
  // history.
  const {contents} = stagedOf(history)
  return {decodes, written: decodes ? JSON.parse(contents) : undefined}
}

const model = (history: History): Expected => {
  const missing = missingOf(history)
  const {run} = history
  const reach = reachOf(history, missing)
  const eventName = eventNameOf(run)
  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      badSha: badShaOf(history),
      eventName,
      debug: history.debug,
      log: eventLogOf(history),
      reach
    }
  }
  // Another event always misses a piece, so a run that builds has a branch.
  const branch = branchOf(run) ?? ''
  return {
    ok: true,
    eventName,
    branch,
    tag: 'refType' in run && run.refType === 'tag',
    refPrefix: refPrefixOf(run),
    fullRefOnly: run.kind === 'push' || run.kind === 'workflow_dispatch',
    sha: run.kind === 'workflow_run' ? run.headSha : history.sha,
    repo: {owner: history.owner, repo: history.repo, node_id: history.nodeId},
    graphqlEndpoint: history.graphqlUrl || 'https://api.github.com/graphql',
    apiUrl: history.apiUrl || 'https://api.github.com',
    debug: history.debug,
    log: eventLogOf(history),
    reach
  }
}

// --- Driver ------------------------------------------------------------------

const EVENT_DIR = mkdtempSync(path.join(tmpdir(), 'context-oracle-'))
afterAll(() => {
  rmSync(EVENT_DIR, {recursive: true, force: true})
})
// One file, rewritten for each history: the driver runs them one at a time.

const KEYS = [
  'GITHUB_HEAD_REF',
  'GITHUB_BASE_REF',
  'GITHUB_REF',
  'GITHUB_REF_NAME',
  'GITHUB_SHA',
  'GITHUB_EVENT_NAME',
  'GITHUB_EVENT_PATH',
  'GITHUB_REPOSITORY',
  'GITHUB_GRAPHQL_URL',
  'GITHUB_API_URL'
] as const
type Env = Partial<Record<(typeof KEYS)[number], string | undefined>>

const REPOSITORY_ID = 7

/** The payload fields the runs write, as the webhook schemas name them. */
interface Payload {
  action?: string
  pull_request?: {
    node_id: string
    head: {ref: string; repo: {id?: number}}
  }
  workflow_run?: {
    event?: string
    head_repository: {id?: number}
    head_branch: string | null
    head_sha: string
    pull_requests: ReadonlyArray<{
      number: number
      head: {ref: string; sha: string}
      base: {repo?: {id: number}}
    }>
  }
  ref?: string
  ref_type?: RefType
  deleted?: boolean
  repository?: {id?: number; node_id: string | number} | undefined
}

/**
 * The `GITHUB_REF` of the other events that don't run on the default branch,
 * from the "Events that trigger workflows" table.
 */
const OTHER_REFS: Partial<Record<string, string>> = {
  release: 'refs/tags/v1.0.0',
  merge_group: 'refs/heads/gh-readonly-queue/main/pr-7-abc',
  pull_request_review: 'refs/pull/7/merge',
  pull_request_review_comment: 'refs/pull/7/merge'
}

const fullRef = (type: RefType, name: string) =>
  `refs/${type === 'tag' ? 'tags' : 'heads'}/${name}`

/**
 * The variables and payload GitHub writes for the run, from "Events that
 * trigger workflows" (`GITHUB_SHA` and `GITHUB_REF` columns) and the webhook
 * payload schemas.
 */
const runnerOf = (history: History): {env: Env; payload: Payload} => {
  const {run, defaultBranch, sha: tip} = history
  const onDefault = {
    GITHUB_REF: `refs/heads/${defaultBranch}`,
    GITHUB_REF_NAME: defaultBranch,
    GITHUB_SHA: tip
  }
  const onRef = (type: RefType, name: string) => ({
    GITHUB_REF: fullRef(type, name),
    GITHUB_REF_NAME: name,
    GITHUB_SHA: tip
  })
  switch (run.kind) {
    case 'pull_request': {
      // A merged pull request's run is on the branch it was merged into.
      const merged = isMerged(run)
      const into = run.base ?? defaultBranch
      return {
        env: {
          GITHUB_HEAD_REF: run.head,
          GITHUB_BASE_REF: into,
          GITHUB_REF: merged
            ? `refs/heads/${into}`
            : `refs/pull/${run.number}/merge`,
          GITHUB_REF_NAME: merged ? into : `${run.number}/merge`,
          GITHUB_SHA: tip
        },
        payload: {
          action: run.action,
          pull_request: {
            node_id: 'PR_kwDO',
            head: {ref: run.head, repo: {id: REPOSITORY_ID}}
          }
        }
      }
    }
    case 'workflow_run': {
      return {
        env: onDefault,
        payload: {
          workflow_run: {
            event: 'push',
            head_repository: {id: REPOSITORY_ID},
            head_branch: run.headBranch,
            head_sha: run.headSha,
            pull_requests: []
          }
        }
      }
    }
    case 'push': {
      // "When you delete a branch, the SHA in the workflow run (and its
      // associated refs) reverts to the default branch of the repository."
      const ref = fullRef(run.refType, run.name)
      return {
        env: run.deleted ? onDefault : onRef(run.refType, run.name),
        payload: {ref, deleted: run.deleted}
      }
    }
    case 'workflow_dispatch': {
      return {
        env: onRef(run.refType, run.name),
        payload: {ref: fullRef(run.refType, run.name)}
      }
    }
    case 'create': {
      return {
        env: onRef(run.refType, run.name),
        payload: {ref: run.name, ref_type: run.refType}
      }
    }
    case 'delete': {
      return {env: onDefault, payload: {ref: run.name, ref_type: run.refType}}
    }
    case 'other': {
      const ref = OTHER_REFS[run.eventName]
      return {
        env: ref
          ? {
              GITHUB_REF: ref,
              GITHUB_REF_NAME: ref.split('/').slice(2).join('/'),
              GITHUB_SHA: tip
            }
          : onDefault,
        // A code scanning alert names the branch it was found on.
        payload:
          run.eventName === 'code_scanning_alert'
            ? {ref: `refs/heads/${defaultBranch}`}
            : {}
      }
    }
  }
}

/** Empties the head's name, if the payload still has a pull request. */
const emptyHead = (payload: Payload) => {
  if (payload.pull_request) {
    payload.pull_request.head.ref = ''
  }
}

/** Removes every name of the ref the run is about, wherever GitHub puts it. */
const dropRefNames = (run: Run, env: Env, payload: Payload) => {
  env.GITHUB_HEAD_REF = undefined
  if (run.kind === 'pull_request') {
    env.GITHUB_REF = undefined
    env.GITHUB_REF_NAME = undefined
    emptyHead(payload)
  } else if (run.kind === 'workflow_run') {
    // The webhook schema types head_branch as string or null.
    if (payload.workflow_run) {
      // oxlint-disable-next-line unicorn/no-null
      payload.workflow_run.head_branch = null
    }
  } else if (run.kind === 'delete') {
    payload.ref = ''
  } else {
    env.GITHUB_REF = undefined
    env.GITHUB_REF_NAME = undefined
    delete payload.ref
  }
}

const applyFault = (
  fault: Fault,
  history: History,
  env: Env,
  payload: Payload
): string | undefined => {
  switch (fault) {
    case 'event name unset': {
      env.GITHUB_EVENT_NAME = undefined
      return
    }
    case 'event path unset': {
      env.GITHUB_EVENT_PATH = undefined
      return
    }
    case 'event file missing': {
      env.GITHUB_EVENT_PATH = path.join(EVENT_DIR, 'missing.json')
      return
    }
    case 'event file not JSON': {
      return '{"truncated'
    }
    case 'payload object missing': {
      delete payload.pull_request
      delete payload.workflow_run
      return
    }
    case 'fork check field missing': {
      const field = forkCheckFault(history)
      if (field === 'own number') {
        delete payload.repository?.id
      } else if (field === 'head number') {
        delete payload.pull_request?.head.repo.id
        delete payload.workflow_run?.head_repository.id
      } else {
        delete payload.workflow_run?.event
      }
      return
    }
    case 'listed pull request has no base': {
      if (payload.workflow_run) {
        const {head_branch: ref, head_sha} = payload.workflow_run
        payload.workflow_run.pull_requests = [
          {number: 1, head: {ref: ref ?? 'main', sha: head_sha}, base: {}}
        ]
      }
      return
    }
    case 'repository malformed': {
      // The last is unset, as on a machine that isn't a runner.
      env.GITHUB_REPOSITORY = ['', 'noslash', '/r', 'o/', 'a/b/c', undefined][
        history.variant
      ]
      return
    }
    case 'node id missing': {
      const fault = nodeIdFault(history)
      payload.repository =
        fault === 'no repository'
          ? undefined
          : {...payload.repository, node_id: fault === 'a number' ? 5 : ''}
      return
    }
    case 'GITHUB_SHA malformed': {
      env.GITHUB_SHA = badShaOf(history)
      return
    }
    case 'head_sha malformed': {
      if (payload.workflow_run) {
        payload.workflow_run.head_sha = badShaOf(history)
      }
      return
    }
    case 'ref name missing': {
      dropRefNames(history.run, env, payload)
      return
    }
    case 'payload ref missing': {
      // As in a workflow_dispatch payload written by hand, or by `act`.
      delete payload.ref
      return
    }
    case 'pushed ref has no name': {
      // Its prefix only, so the ref is there but names nothing.
      if (payload.ref !== undefined && 'refType' in history.run) {
        payload.ref = fullRef(history.run.refType, '')
      }
      return
    }
    case 'head ref unset': {
      env.GITHUB_HEAD_REF = undefined
      return
    }
    case 'pull request head empty': {
      emptyHead(payload)
      return
    }
  }
}

/** The run's variables and event file, with its faults applied. */
const stagedOf = (history: History) => {
  const runner = runnerOf(history)
  const payload: Payload = {
    ...runner.payload,
    repository: {id: REPOSITORY_ID, node_id: history.nodeId}
  }
  const file = path.join(EVENT_DIR, 'event.json')
  const env: Env = {
    ...runner.env,
    GITHUB_EVENT_NAME: eventNameOf(history.run),
    GITHUB_EVENT_PATH: file,
    GITHUB_REPOSITORY: `${history.owner}/${history.repo}`,
    GITHUB_GRAPHQL_URL: history.graphqlUrl,
    GITHUB_API_URL: history.apiUrl
  }
  let contents: string | undefined
  for (const fault of faultsOf(history)) {
    contents = applyFault(fault, history, env, payload) ?? contents
  }
  return {file, env, contents: contents ?? JSON.stringify(payload)}
}

/** Writes the run's variables and event file. */
const stage = (history: History) => {
  const {file, env, contents} = stagedOf(history)
  writeFileSync(file, contents)
  for (const key of KEYS) {
    const value = env[key]
    // A runner leaves a variable it doesn't set empty; a local run, unset.
    vi.stubEnv(key, value ?? (history.unsetAsEmpty ? '' : undefined))
  }
}

type Outcome =
  | {
      ok: true
      eventName: string
      branch: string
      tag: unknown
      ref: string
      sha: string
      repo: unknown
      graphqlEndpoint: string
      apiUrl: string
    }
  | {ok: false; tag: string; message: string}

type ContextShape = GitHubContext['Service']

const outcomeOf = (exit: Exit.Exit<ContextShape, unknown>): Outcome => {
  if (Exit.isSuccess(exit)) {
    // A broken production can succeed with no context; the laws then see it.
    const context = exit.value as Partial<ContextShape> | undefined
    return {
      ok: true,
      eventName: String(context?.event?.eventName),
      branch: String(context?.branch),
      tag: context?.tag,
      ref: String(context?.ref),
      sha: String(context?.sha),
      repo: {...context?.repo},
      graphqlEndpoint: String(context?.graphqlEndpoint),
      apiUrl: String(context?.apiUrl)
    }
  }
  const failure = Cause.findErrorOption(exit.cause)
  if (failure._tag === 'Some') {
    const error = failure.value as {_tag?: string; message?: string} | undefined
    return {
      ok: false,
      tag: String(error?._tag),
      // The directory is random per run; the laws read only what follows it.
      message: String(error?.message).replaceAll(EVENT_DIR, '<event dir>')
    }
  }
  return {ok: false, tag: 'defect', message: Cause.pretty(exit.cause)}
}

/**
 * Production, loaded here rather than imported, so a module that fails to
 * load is an outcome the laws reject, not a file that fails to load.
 */
const loadContext = () =>
  import('@/common/github/context.js').then(
    module => ({ok: true as const, GitHubContext: module.GitHubContext}),
    (error: unknown) => ({ok: false as const, message: String(error)})
  )

const driver = async (
  history: History,
  observe: (checkpoint: string, value: unknown) => void
) => {
  const loaded = await loadContext()
  if (!loaded.ok) {
    observe('outcome', {ok: false, tag: 'load', message: loaded.message})
    observe('debug lines', [])
    return
  }
  stage(history)
  vi.mocked(isDebug).mockReturnValue(history.debug)
  vi.mocked(debug).mockClear()
  const {GitHubContext: Service} = loaded
  const exit = Effect.runSyncExit(
    Effect.gen(function* () {
      return yield* Service
    }).pipe(Effect.provide(Service.layer))
  )
  observe('outcome', outcomeOf(exit))
  observe(
    'debug lines',
    vi.mocked(debug).mock.calls.map(([message]) => String(message))
  )
}

// --- Check -------------------------------------------------------------------

type Trace = ReadonlyArray<{checkpoint: string; value: unknown}>

const outcomeIn = (trace: Trace) =>
  trace.find(observation => observation.checkpoint === 'outcome')
    ?.value as Outcome

const debugLinesIn = (trace: Trace) =>
  (trace.find(observation => observation.checkpoint === 'debug lines')?.value ??
    []) as ReadonlyArray<string>

const LAW_BRANCH = 'run-context/branch'
const LAW_REF = 'run-context/ref'
const LAW_COMMIT = 'run-context/commit'
const LAW_REPOSITORY = 'run-context/repository'
const LAW_FAILURE = 'run-context/named-failure'

const violated = (
  law: string,
  difference: string,
  values: {actual: unknown; expected: unknown}
) => violation('outcome', difference, law, values)

/** Only a context the laws expect has values to judge. */
const built = (expected: Expected, trace: Trace) => {
  const outcome = outcomeIn(trace)
  return expected.ok && outcome.ok ? {expected, outcome} : undefined
}

/** L1 and L3: one field of the context, against the model's. */
/** L1 and L3: fields of the context, against the model's. */
type Field = 'branch' | 'tag' | 'sha'

const pickFields = (
  from: Record<Field, unknown>,
  fields: ReadonlyArray<Field>
) => Object.fromEntries(fields.map(field => [field, from[field]]))

const checkFields =
  (law: string, fields: ReadonlyArray<Field>) =>
  (_history: History, trace: Trace, expected: Expected) => {
    const both = built(expected, trace)
    return both
      ? (differs(
          'outcome',
          law,
          pickFields(both.outcome, fields),
          pickFields(both.expected, fields)
        ) ?? pass)
      : pass
  }

const checkRef = (_history: History, trace: Trace, expected: Expected) => {
  const both = built(expected, trace)
  if (!both) {
    return pass
  }
  // Against the branch the context gave, so a wrong branch with a ref that
  // follows it passes here and fails only the branch law.
  const {branch, ref} = both.outcome
  const full = `${both.expected.refPrefix}${branch}`
  const named = both.expected.fullRefOnly ? [full] : [branch, full]
  return named.includes(ref)
    ? pass
    : violated(LAW_REF, `ref '${ref}' does not name branch '${branch}'`, {
        actual: ref,
        expected: named
      })
}

/** Whether every value `logged` holds is in `written` too. */
const within = (logged: unknown, written: unknown): boolean => {
  if (typeof logged !== 'object' || logged === null) {
    return Object.is(logged, written)
  }
  if (typeof written !== 'object' || written === null) {
    return false
  }
  const source = written as Record<string, unknown>
  return Object.entries(logged).every(
    ([key, value]) => key in source && within(value, source[key])
  )
}

const parsedAfter = (prefix: string, line: string | undefined): unknown => {
  return line?.startsWith(prefix)
    ? parseJson(line.slice(prefix.length))
    : undefined
}

/** L4: the event lines, when the event decoded: its name, then its payload. */
const eventLinesDifference = (
  lines: ReadonlyArray<string>,
  expected: Expected
): string | undefined => {
  const [name, payloadLine] = lines
  if (name !== `eventName: ${expected.eventName}`) {
    return `the first debug line is '${name}', not the event name`
  }
  const logged = parsedAfter('payload: ', payloadLine)
  const written = expected.log.written as Payload | undefined
  if (logged === undefined || !within(logged, written)) {
    return 'the payload line holds what the event file does not'
  }
  const repository = (logged as {repository?: unknown}).repository
  if (written?.repository === undefined) {
    return
  }
  // The number is read only where a commit may be in another repository.
  const {id, node_id} = written.repository
  const owed =
    expected.eventName === 'pull_request' ||
    expected.eventName === 'workflow_run'
      ? {id, node_id}
      : {node_id}
  return within(owed, repository)
    ? undefined
    : 'the payload line leaves out the repository'
}

/** L4: the context line, the context's own fields with the event as a note. */
const contextLineDifference = (
  line: string | undefined,
  outcome: Extract<Outcome, {ok: true}>
): string | undefined => {
  const logged = parsedAfter('context: ', line) as
    | Record<string, unknown>
    | undefined
  const {event, ...others} = logged ?? {}
  const {ok: _ok, eventName: _eventName, ...owed} = outcome
  return typeof event === 'string' && isDeepStrictEqual(others, owed)
    ? undefined
    : `the context line '${line}' is not the context without its event`
}

const debugDifference = (
  lines: ReadonlyArray<string>,
  expected: Expected,
  outcome: Outcome
): string | undefined => {
  if (!expected.debug || !expected.log.decodes) {
    return lines.length === 0 ? undefined : 'logged with nothing to log'
  }
  if (!expected.ok || !outcome.ok) {
    // A failure after the event decoded may log the event, never a context.
    return lines.length === 0
      ? undefined
      : (eventLinesDifference(lines, expected) ??
          (lines.length === 2 ? undefined : 'a failed context was logged'))
  }
  return lines.length === 3
    ? (eventLinesDifference(lines, expected) ??
        contextLineDifference(lines[2], outcome))
    : `${lines.length} debug lines, not the event name, payload and context`
}

const checkRepository = (
  _history: History,
  trace: Trace,
  expected: Expected
) => {
  const lines = debugLinesIn(trace)
  const both = built(expected, trace)
  if (both) {
    const {outcome} = both
    const wrong = differs(
      'outcome',
      LAW_REPOSITORY,
      {
        repo: outcome.repo,
        graphqlEndpoint: outcome.graphqlEndpoint,
        apiUrl: outcome.apiUrl
      },
      {
        repo: both.expected.repo,
        graphqlEndpoint: both.expected.graphqlEndpoint,
        apiUrl: both.expected.apiUrl
      }
    )
    if (wrong) {
      return wrong
    }
  }
  const difference = debugDifference(lines, expected, outcomeIn(trace))
  return difference === undefined
    ? pass
    : violation('debug lines', difference, LAW_REPOSITORY, {
        actual: lines,
        expected: expected.log
      })
}

/** Whether `message` names `piece`, as a user reading the annotation sees it. */
const names = (
  piece: Piece,
  message: string,
  expected: Extract<Expected, {ok: false}>
): boolean => {
  switch (piece) {
    case 'event name': {
      return /^(eventName .* is not supported|GitHub Action event name '.*' not supported\.)$/.test(
        message
      )
    }
    case 'event file': {
      return /^GITHUB_EVENT_PATH (is not set|.+ does not exist|.+ is not valid JSON)$/.test(
        message
      )
    }
    case 'payload': {
      return message.includes(`is not a ${expected.eventName} payload: `)
    }
    case 'repository': {
      return /\bGITHUB_REPOSITORY\b.*'owner\/repo'/.test(message)
    }
    case 'node id': {
      return /\bnode_id\b/.test(message)
    }
    case 'branch': {
      return /\bno branch\b/.test(message)
    }
    case 'commit': {
      return message === `context: '${expected.badSha}' is not a commit sha`
    }
    case 'ref': {
      return /\bno (ref|head_branch)\b/.test(message)
    }
  }
}

const checkFailure = (_history: History, trace: Trace, expected: Expected) => {
  const outcome = outcomeIn(trace)
  if (expected.ok) {
    return outcome.ok
      ? (differs(
          'outcome',
          LAW_FAILURE,
          outcome.eventName,
          expected.eventName
        ) ?? pass)
      : violated(LAW_FAILURE, `a valid run failed: ${outcome.message}`, {
          actual: outcome,
          expected: 'a context'
        })
  }
  if (outcome.ok) {
    return violated(
      LAW_FAILURE,
      `built a context with ${expected.missing.join(', ')} missing`,
      {actual: outcome, expected: {missing: expected.missing}}
    )
  }
  const named =
    outcome.tag === 'GitHubContextError' &&
    expected.missing.some(piece => names(piece, outcome.message, expected))
  return named
    ? pass
    : violated(
        LAW_FAILURE,
        `failed with ${outcome.tag} '${outcome.message}', naming none of ${expected.missing.join(', ')}`,
        {actual: outcome, expected: {missing: expected.missing}}
      )
}

// --- Properties --------------------------------------------------------------

const base = (overrides: Partial<History> = {}): History => ({
  run: {kind: 'push', refType: 'branch', name: 'feature/x', deleted: false},
  defaultBranch: 'main',
  sha: 'a'.repeat(40),
  owner: 'o',
  repo: 'r',
  nodeId: 'R_kgDOJn0nrA',
  graphqlUrl: undefined,
  apiUrl: undefined,
  unsetAsEmpty: true,
  debug: false,
  faults: undefined,
  variant: 0,
  ...overrides
})

/** A pull request from feature/x, #7, into the default branch. */
const pullRequest = (
  overrides: Partial<Extract<Run, {kind: 'pull_request'}>> = {}
): Run => ({
  kind: 'pull_request',
  head: 'feature/x',
  number: 7,
  action: 'opened',
  merged: false,
  base: undefined,
  ...overrides
})

const constructed = [
  {
    name: 'a merged pull request closes',
    enters: ['a merged pull request'],
    build: (): History =>
      base({
        run: pullRequest({action: 'closed', merged: true})
      })
  },
  {
    name: 'a push deletes feature/x',
    enters: ['a push deletes a ref'],
    build: (): History =>
      base({
        run: {kind: 'push', refType: 'branch', name: 'feature/x', deleted: true}
      })
  },
  {
    name: 'a push to tag v1.0.0',
    enters: ['a tag'],
    build: (): History =>
      base({
        run: {kind: 'push', refType: 'tag', name: 'v1.0.0', deleted: false}
      })
  },
  {
    name: 'a delete of feature/x, run on main',
    enters: ['a delete'],
    build: (): History =>
      base({
        run: {
          kind: 'delete',
          refType: 'branch',
          name: 'feature/x',
          deleted: false
        }
      })
  },
  {
    name: 'a workflow_run whose head is feature/x',
    enters: ['a workflow_run', 'step debug on'],
    build: (): History =>
      base({
        run: {
          kind: 'workflow_run',
          headBranch: 'feature/x',
          headSha: 'b'.repeat(40)
        },
        debug: true
      })
  },
  {
    name: 'a schedule',
    enters: ['an Actions-only event'],
    build: (): History => base({run: {kind: 'other', eventName: 'schedule'}})
  },
  {
    name: 'a code scanning alert',
    enters: ['a code scanning alert', 'another webhook event'],
    build: (): History =>
      base({run: {kind: 'other', eventName: 'code_scanning_alert'}})
  },
  {
    name: 'a release',
    enters: ['another webhook event'],
    build: (): History => base({run: {kind: 'other', eventName: 'release'}})
  },
  {
    name: 'a local pull_request run',
    enters: ['a local pull_request run'],
    build: (): History =>
      base({
        run: pullRequest(),
        unsetAsEmpty: false,
        faults: ['head ref unset']
      })
  },
  {
    name: 'no branch and a bad commit',
    enters: ['several faults, several pieces missing'],
    build: (): History =>
      base({faults: ['ref name missing', 'GITHUB_SHA malformed'], variant: 1})
  },
  {
    name: 'empty endpoint variables',
    enters: ['an empty endpoint variable'],
    build: (): History => base({graphqlUrl: '', apiUrl: '', debug: true})
  },
  {
    name: 'GITHUB_REPOSITORY unset',
    enters: ['GITHUB_REPOSITORY unset'],
    build: (): History =>
      base({unsetAsEmpty: false, faults: ['repository malformed'], variant: 5})
  },
  {
    name: 'a bad commit',
    enters: ['only the commit malformed'],
    build: (): History => base({faults: ['GITHUB_SHA malformed'], variant: 2})
  },
  {
    name: 'a dispatch whose repository has a number for a node id',
    enters: ['a node id of another type'],
    build: (): History =>
      base({
        run: {
          kind: 'workflow_dispatch',
          refType: 'branch',
          name: 'feature/x',
          deleted: false
        },
        faults: ['node id missing'],
        variant: 2
      })
  },
  {
    name: 'a workflow_run that lists a pull request into no repository',
    enters: ['a listed pull request with no base repository'],
    build: (): History =>
      base({
        run: {
          kind: 'workflow_run',
          headBranch: 'feature/x',
          headSha: 'b'.repeat(40)
        },
        faults: ['listed pull request has no base']
      })
  },
  ...(['own number', 'head number'] as const).map((field, variant) => ({
    name: `a pull request's payload with no ${field}`,
    enters: [`a payload with no ${field}`],
    build: (): History =>
      base({run: pullRequest(), faults: ['fork check field missing'], variant})
  })),
  ...(['own number', 'head number', 'starting event'] as const).map(
    (field, variant) => ({
      name: `a workflow_run's payload with no ${field}`,
      enters: [`a payload with no ${field}`],
      build: (): History =>
        base({
          run: {
            kind: 'workflow_run',
            headBranch: 'feature/x',
            headSha: 'b'.repeat(40)
          },
          faults: ['fork check field missing'],
          variant
        })
    })
  ),
  {
    name: 'a local pull_request with no head',
    enters: ['no head anywhere'],
    build: (): History =>
      base({
        run: pullRequest(),
        unsetAsEmpty: false,
        faults: ['head ref unset', 'pull request head empty']
      })
  },
  {
    name: 'a push to a branch named refs/heads/x',
    enters: ['a name that starts like a ref'],
    build: (): History =>
      base({
        run: {
          kind: 'push',
          refType: 'branch',
          name: 'refs/heads/x',
          deleted: true
        }
      })
  },
  {
    name: 'a dispatch whose payload has no ref',
    enters: ['a payload with no ref'],
    build: (): History =>
      base({
        run: {
          kind: 'workflow_dispatch',
          refType: 'branch',
          name: 'feature/x',
          deleted: false
        },
        faults: ['payload ref missing']
      })
  },
  {
    name: 'a push whose ref names nothing',
    enters: ['a pushed ref with no name'],
    build: (): History => base({faults: ['pushed ref has no name']})
  },
  {
    name: 'a pull request merged into release/1',
    enters: ['merged into another branch', 'a merged pull request'],
    build: (): History =>
      base({
        run: pullRequest({action: 'closed', merged: true, base: 'release/1'})
      })
  }
]

const LIMITS =
  "The decoded event is checked only for its name and, in the debug lines, for holding nothing the event file lacks. A fork's pull request from a branch named like the base repository's default branch is about that name; refusing to deploy it is deploy.oracle.ts's. What a runner sets for a branch-deleting push is taken from the docs (it \"reverts to the default branch\"), not seen in a run; a tag-deleting push is assumed to be written the same way. Endpoint variables are unset, empty or a valid URL. A short ref naming both a branch and a tag is resolved by GitHub, not here."

const DECISION =
  "Decisions by Andy Kenward (GitHub andykenward), 2026-12-20: the laws as stated; a branch-deleting push is about the deleted branch; the context builds only for pull_request, push, create, delete, workflow_dispatch and workflow_run, and fails on every other event, code_scanning_alert included, since it is not a workflow trigger; a pull_request's branch is its payload's head, with or without GITHUB_HEAD_REF; a push's and a dispatch's ref is fully formed; the event debug lines are judged; a fork head named like the default branch, and the unverified deleting-push premises, are limits; a run about a tag says so in tag, and the delete action deletes nothing for it, since GitHub lists a tag's deployments with a same-named branch's. 2026-12-22: a payload without the repository numbers that tell a fork's commit from this repository's fails."

const common = {
  histories: {
    arbitrary,
    states: [...new Set(constructed.flatMap(history => history.enters))],
    runs: 300,
    fixedSeeds: [1, 20_261_220],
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

const outcomeAs = (change: (outcome: Outcome) => Outcome) =>
  observationAs('outcome', change)

const withField = (field: string, value: unknown) =>
  outcomeAs(outcome => ({...outcome, [field]: value}))

oracleProperty({
  ...common,
  owns: [
    'src/common/github/context.ts',
    'src/common/github/workflow-event/workflow-event.ts',
    'src/common/github/workflow-event/types.ts'
  ],
  id: LAW_BRANCH,
  law: {
    statement:
      "For every run of pull_request, push, create, delete, workflow_dispatch or workflow_run as GitHub writes it, branch is the branch or tag the run is about: the pull request's head, the pushed, created, deleted or dispatched ref's short name, or the triggering run's head_branch; never the default branch a delete, a branch-deleting push or a workflow_run runs on. tag is true exactly when that ref is a tag.",
    authority: `.claude/rules/action-runtime.md, Branch and sha; README.md, Fork pull requests: "uses its head commit SHA and branch"; delete/README.md, Quick start: "On a delete event it deletes the deployments of the deleted branch, read from the event payload"; GitHub docs, Events that trigger workflows (GITHUB_REF per event). ${DECISION}`,
    limits: LIMITS
  },
  check: checkFields(LAW_BRANCH, ['branch', 'tag']),
  calibrations: [
    {
      name: 'deletes the default branch on a delete',
      law: LAW_BRANCH,
      history: {constructed: 'a delete of feature/x, run on main'},
      corrupt: withField('branch', 'main')
    },
    {
      name: 'takes a pushed tag for a branch',
      law: LAW_BRANCH,
      history: {constructed: 'a push to tag v1.0.0'},
      corrupt: withField('tag', false)
    },
    {
      name: "takes a local pull request's merge ref as its branch",
      law: LAW_BRANCH,
      history: {constructed: 'a local pull_request run'},
      corrupt: withField('branch', '7/merge')
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/github/context.ts',
    'src/common/github/workflow-event/workflow-event.ts',
    'src/common/github/workflow-event/types.ts'
  ],
  id: LAW_REF,
  law: {
    statement:
      'For every such run, ref names the same branch or tag as branch: on push and workflow_dispatch the fully formed refs/heads/<branch> or refs/tags/<branch>, on the others that or branch itself.',
    authority: `src/common/github/context.ts, getGitHubContextRef: "The ref of branch, fully formed when the payload carries it … so deployments and comments get a consistent source branch/commit pair"; .claude/rules/action-runtime.md, Branch and sha. ${DECISION}`,
    limits: LIMITS
  },
  check: checkRef,
  calibrations: [
    {
      name: 'records the deployment on the pull request merge ref',
      law: LAW_REF,
      history: {constructed: 'a merged pull request closes'},
      corrupt: withField('ref', 'refs/pull/7/merge')
    },
    {
      name: 'records a pushed tag by its short name',
      law: LAW_REF,
      history: {constructed: 'a push to tag v1.0.0'},
      corrupt: withField('ref', 'v1.0.0')
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/github/context.ts',
    'src/common/github/workflow-event/workflow-event.ts',
    'src/common/github/workflow-event/types.ts'
  ],
  id: LAW_COMMIT,
  law: {
    statement:
      "For every such run, sha is the triggering run's head_sha on workflow_run and GITHUB_SHA otherwise; a value that is not 40 lowercase hex digits fails, naming it.",
    authority: `README.md, Fork pull requests: "uses its head commit SHA and branch for the deployment metadata"; __tests__/common/github/context.test.ts, "fails when GITHUB_SHA is not a commit sha". ${DECISION}`,
    limits: LIMITS
  },
  check: checkFields(LAW_COMMIT, ['sha']),
  calibrations: [
    {
      name: "records the default branch's tip for a workflow_run",
      law: LAW_COMMIT,
      history: {constructed: 'a workflow_run whose head is feature/x'},
      corrupt: withField('sha', 'a'.repeat(40))
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/github/context.ts',
    'src/common/github/workflow-event/workflow-event.ts',
    'src/common/github/workflow-event/types.ts'
  ],
  id: LAW_REPOSITORY,
  law: {
    statement:
      "For every run that builds, repo is the owner and name GITHUB_REPOSITORY holds and the payload's repository.node_id; graphqlEndpoint and apiUrl are GITHUB_GRAPHQL_URL and GITHUB_API_URL, or api.github.com's when unset or empty; with step debug on, the debug lines are the event name, the decoded payload (holding nothing the event file lacks, and its repository) and the context's fields with the event left out, a failure after the event decoded logging at most the first two; with step debug off, or no event to decode, none.",
    authority: `__tests__/common/github/context.test.ts: "fails when GITHUB_REPOSITORY has more than one slash", "falls back to api.github.com without the API URL variables", "logs the context but not the event with step debug logging on". ${DECISION}`,
    limits: LIMITS
  },
  check: checkRepository,
  calibrations: [
    {
      name: 'ignores an Enterprise Server API URL',
      law: LAW_REPOSITORY,
      history: {constructed: 'empty endpoint variables'},
      corrupt: withField('apiUrl', 'https://ghe.example.com/api/v3')
    },
    {
      name: 'leaves the payload out of the debug log',
      law: LAW_REPOSITORY,
      history: {constructed: 'a workflow_run whose head is feature/x'},
      corrupt: observationAs('debug lines', (lines: ReadonlyArray<string>) =>
        lines.filter(line => !line.startsWith('payload: '))
      )
    }
  ]
})

oracleProperty({
  ...common,
  owns: [
    'src/common/github/context.ts',
    'src/common/github/workflow-event/workflow-event.ts',
    'src/common/github/workflow-event/types.ts'
  ],
  id: LAW_FAILURE,
  law: {
    statement:
      'For every run of pull_request, push, create, delete, workflow_dispatch or workflow_run as GitHub writes it, the layer builds a context for that event; any other event, and any run missing a piece the context reads (the event name, the event file, a payload field, the repository, its node id, the branch, the commit or the ref), fails with GitHubContextError naming a piece that is missing. An empty variable counts as unset.',
    authority: `src/common/github/workflow-event/workflow-event.ts, getWorkflowEvent and readEventPayloadFile: "each throw naming the problem"; __tests__/common/github/context.test.ts, its failure tests. ${DECISION}`,
    limits: LIMITS
  },
  check: checkFailure,
  calibrations: [
    {
      name: 'fails a valid push',
      law: LAW_FAILURE,
      history: {constructed: 'a push to tag v1.0.0'},
      corrupt: outcomeAs(() => ({
        ok: false,
        tag: 'GitHubContextError',
        message: 'context: no branch'
      }))
    },
    {
      name: 'names a piece that is there',
      law: LAW_FAILURE,
      history: {constructed: 'no branch and a bad commit'},
      corrupt: outcomeAs(() => ({
        ok: false,
        tag: 'GitHubContextError',
        message: 'context.repo: no repo node_id in payload'
      }))
    }
  ]
})
