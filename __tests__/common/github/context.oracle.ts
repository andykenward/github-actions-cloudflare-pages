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
 * the event payload"). Ref: `ref` names that same branch, short or fully
 * formed ("Keep ref aligned with branch", context.ts). Commit: `sha` is the
 * triggering run's `head_sha` on `workflow_run`, `GITHUB_SHA` otherwise, and a
 * value that is not 40 lowercase hex digits fails naming it. Repository:
 * `repo` is the two parts of `GITHUB_REPOSITORY` and the payload's
 * `repository.node_id`, the endpoints are their variables or api.github.com,
 * and with step debug on one debug line holds the context without the event.
 * Named failure: such a run builds a context for its event; any other event,
 * and any run missing a piece the context reads, fails with
 * `GitHubContextError` naming a piece that is missing. With several missing,
 * any of them may be named. An empty variable counts as unset, as a runner
 * sets `GITHUB_HEAD_REF=''` on a push.
 *
 * How the oracle knows: each history is a run described in those terms plus
 * a list of faults. The driver writes the variables and event file GitHub
 * would for the run, applies the faults, and builds the layer. The model reads
 * the expected branch off the run itself, never off the variables, and lists
 * the pieces the faults remove. The check compares the context, or the error,
 * and the debug lines.
 *
 * Limits: a `pull_request` run without `GITHUB_HEAD_REF`, which only a local
 * run has, must build, but its branch and ref are not judged. A
 * `code_scanning_alert` run, whose `GITHUB_REF` the docs leave out, is not
 * generated. The decoded `event` is checked only for its name. The
 * `eventName` and `payload` debug lines are not checked. Endpoint variables
 * are unset, empty or a valid URL, never an invalid one. A short ref that
 * names both a branch and a tag is not resolved here: `checkEnvironment`
 * passes it to GitHub.
 */

import {mkdtempSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'

import {debug, isDebug} from '@actions/core'
import {differs, oracleProperty, pass, violation} from '@tanstack/oracles'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import fc from 'fast-check'
import {vi} from 'vitest'

import type {GitHubContext} from '@/common/github/context.js'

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
  'repository malformed',
  'node id missing',
  'GITHUB_SHA malformed',
  'head_sha malformed',
  'ref name missing',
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

/** Events GitHub can trigger an action with that report their own name. */
const ACTIONS_ONLY = ['schedule', 'pull_request_target'] as const

const COVERED = new Set<string>([
  'pull_request',
  'workflow_run',
  'push',
  'create',
  'delete',
  'workflow_dispatch',
  // Its payload carries a `ref`, but the docs give no `GITHUB_REF` for it.
  'code_scanning_alert'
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
    merged: fc.boolean()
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
      /** `undefined` when the laws leave the branch and ref open. */
      branch: string | undefined
      /** L2: the fully formed prefix of a ref naming the branch or tag. */
      refPrefix: string
      sha: string
      repo: {owner: string; repo: string; node_id: string}
      graphqlEndpoint: string
      apiUrl: string
      debug: boolean
      reach: ReadonlyArray<string>
    }
  | {
      ok: false
      missing: ReadonlyArray<Piece>
      /** The malformed commit, which its failure quotes. */
      badSha: string
      eventName: string
      debug: boolean
      reach: ReadonlyArray<string>
    }

const eventNameOf = (run: Run): string =>
  run.kind === 'other' ? run.eventName : run.kind

/** A fault changes only the runs it can apply to. */
const applies = (fault: Fault, run: Run): boolean => {
  switch (fault) {
    case 'payload object missing': {
      return run.kind === 'pull_request' || run.kind === 'workflow_run'
    }
    case 'head_sha malformed': {
      return run.kind === 'workflow_run'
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

/** The pieces the run's faults leave out, and the one its event never has. */
const missingOf = (history: History): ReadonlyArray<Piece> => {
  const missing = new Set<Piece>()
  const {run} = history
  const faults = faultsOf(history)
  if (run.kind === 'other') {
    // Rejected by name, or a payload with no ref for the context to read.
    missing.add(
      (ACTIONS_ONLY as ReadonlyArray<string>).includes(run.eventName)
        ? 'event name'
        : 'ref'
    )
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
      case 'payload object missing': {
        missing.add('payload')
        break
      }
      case 'repository malformed': {
        missing.add('repository')
        break
      }
      case 'node id missing': {
        missing.add('node id')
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
      case 'ref name missing': {
        missing.add('branch')
        missing.add('ref')
        break
      }
      case 'head ref unset': {
        break
      }
      case 'pull request head empty': {
        // With GITHUB_HEAD_REF there, the payload's head is not read.
        if (faults.includes('head ref unset')) {
          missing.add('ref')
        }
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
    run.kind === 'pull_request' && run.action === 'closed' && run.merged
      ? 'a merged pull request'
      : undefined,
    run.kind === 'push' && run.deleted ? 'a push deletes a ref' : undefined,
    'refType' in run && run.refType === 'tag' ? 'a tag' : undefined,
    run.kind === 'delete' ? 'a delete' : undefined,
    run.kind === 'workflow_run' ? 'a workflow_run' : undefined,
    run.kind === 'other' && missing.includes('event name')
      ? 'an Actions-only event'
      : undefined,
    run.kind === 'other' && missing.includes('ref')
      ? 'another webhook event'
      : undefined,
    faults.includes('head ref unset') && missing.length === 0
      ? 'a local pull_request run'
      : undefined,
    missing.length > 1 ? 'several pieces missing' : undefined,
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
      reach
    }
  }
  const judged = !faultsOf(history).includes('head ref unset')
  const branch = judged ? branchOf(run) : undefined
  return {
    ok: true,
    eventName,
    branch,
    refPrefix: refPrefixOf(run),
    sha: run.kind === 'workflow_run' ? run.headSha : history.sha,
    repo: {owner: history.owner, repo: history.repo, node_id: history.nodeId},
    graphqlEndpoint: history.graphqlUrl || 'https://api.github.com/graphql',
    apiUrl: history.apiUrl || 'https://api.github.com',
    debug: history.debug,
    reach
  }
}

// --- Driver ------------------------------------------------------------------

const EVENT_DIR = mkdtempSync(path.join(tmpdir(), 'context-oracle-'))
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

/** The payload fields the runs write, as the webhook schemas name them. */
interface Payload {
  action?: string
  pull_request?: {node_id: string; head: {ref: string}}
  workflow_run?: {
    head_branch: string | null
    head_sha: string
    pull_requests: ReadonlyArray<never>
  }
  ref?: string
  ref_type?: RefType
  deleted?: boolean
  repository?: {node_id: string}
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
  switch (run.kind) {
    case 'pull_request': {
      // A merged pull request's run is on the branch it was merged into.
      const merged = run.action === 'closed' && run.merged
      return {
        env: {
          GITHUB_HEAD_REF: run.head,
          GITHUB_BASE_REF: defaultBranch,
          GITHUB_REF: merged
            ? `refs/heads/${defaultBranch}`
            : `refs/pull/${run.number}/merge`,
          GITHUB_REF_NAME: merged ? defaultBranch : `${run.number}/merge`,
          GITHUB_SHA: tip
        },
        payload: {
          action: run.action,
          pull_request: {node_id: 'PR_kwDO', head: {ref: run.head}}
        }
      }
    }
    case 'workflow_run': {
      return {
        env: onDefault,
        payload: {
          workflow_run: {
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
        env: run.deleted
          ? onDefault
          : {GITHUB_REF: ref, GITHUB_REF_NAME: run.name, GITHUB_SHA: tip},
        payload: {ref, deleted: run.deleted}
      }
    }
    case 'workflow_dispatch': {
      const ref = fullRef(run.refType, run.name)
      return {
        env: {GITHUB_REF: ref, GITHUB_REF_NAME: run.name, GITHUB_SHA: tip},
        payload: {ref}
      }
    }
    case 'create': {
      return {
        env: {
          GITHUB_REF: fullRef(run.refType, run.name),
          GITHUB_REF_NAME: run.name,
          GITHUB_SHA: tip
        },
        payload: {ref: run.name, ref_type: run.refType}
      }
    }
    case 'delete': {
      return {env: onDefault, payload: {ref: run.name, ref_type: run.refType}}
    }
    case 'other': {
      return {env: onDefault, payload: {}}
    }
  }
}

/** Removes every name of the ref the run is about, wherever GitHub puts it. */
const dropRefNames = (run: Run, env: Env, payload: Payload) => {
  env.GITHUB_HEAD_REF = undefined
  if (run.kind === 'pull_request') {
    env.GITHUB_REF = undefined
    env.GITHUB_REF_NAME = undefined
    payload.pull_request = {node_id: 'PR_kwDO', head: {ref: ''}}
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
    case 'repository malformed': {
      // The last is unset, as on a machine that isn't a runner.
      env.GITHUB_REPOSITORY = ['', 'noslash', '/r', 'o/', 'a/b/c', undefined][
        history.variant
      ]
      return
    }
    case 'node id missing': {
      payload.repository = history.variant % 2 === 0 ? undefined : {node_id: ''}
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
    case 'head ref unset': {
      env.GITHUB_HEAD_REF = undefined
      return
    }
    case 'pull request head empty': {
      payload.pull_request = {node_id: 'PR_kwDO', head: {ref: ''}}
      return
    }
  }
}

/** Writes the run's variables and event file, with its faults applied. */
const stage = (history: History) => {
  const runner = runnerOf(history)
  const payload: Payload = {
    ...runner.payload,
    repository: {node_id: history.nodeId}
  }
  const file = path.join(EVENT_DIR, 'event.json')
  const env: Env = {
    GITHUB_HEAD_REF: history.unsetAsEmpty ? '' : undefined,
    GITHUB_BASE_REF: history.unsetAsEmpty ? '' : undefined,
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
  writeFileSync(file, contents ?? JSON.stringify(payload))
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
    observe('context debug lines', [])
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
    'context debug lines',
    vi
      .mocked(debug)
      .mock.calls.map(([message]) => String(message))
      .filter(message => message.startsWith('context: '))
  )
}

// --- Check -------------------------------------------------------------------

type Trace = ReadonlyArray<{checkpoint: string; value: unknown}>

const outcomeIn = (trace: Trace) =>
  trace.find(observation => observation.checkpoint === 'outcome')
    ?.value as Outcome

const debugLinesIn = (trace: Trace) =>
  (trace.find(observation => observation.checkpoint === 'context debug lines')
    ?.value ?? []) as ReadonlyArray<string>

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

const checkBranch = (_history: History, trace: Trace, expected: Expected) => {
  const both = built(expected, trace)
  if (!both || both.expected.branch === undefined) {
    return pass
  }
  return (
    differs('outcome', LAW_BRANCH, both.outcome.branch, both.expected.branch) ??
    pass
  )
}

const checkRef = (_history: History, trace: Trace, expected: Expected) => {
  const both = built(expected, trace)
  if (!both || both.expected.branch === undefined) {
    return pass
  }
  // Against the branch the context gave, so a wrong branch with a ref that
  // follows it passes here and fails only the branch law.
  const {branch, ref} = both.outcome
  const named = [branch, `${both.expected.refPrefix}${branch}`]
  return named.includes(ref)
    ? pass
    : violated(LAW_REF, `ref '${ref}' does not name branch '${branch}'`, {
        actual: ref,
        expected: named
      })
}

const checkCommit = (_history: History, trace: Trace, expected: Expected) => {
  const both = built(expected, trace)
  if (!both) {
    return pass
  }
  return (
    differs('outcome', LAW_COMMIT, both.outcome.sha, both.expected.sha) ?? pass
  )
}

const checkRepository = (
  _history: History,
  trace: Trace,
  expected: Expected
) => {
  const lines = debugLinesIn(trace)
  const both = built(expected, trace)
  if (!both) {
    return lines.length === 0
      ? pass
      : violated(LAW_REPOSITORY, 'a failed context was logged', {
          actual: lines,
          expected: []
        })
  }
  const {outcome} = both
  const fields = {
    repo: outcome.repo,
    graphqlEndpoint: outcome.graphqlEndpoint,
    apiUrl: outcome.apiUrl
  }
  const owed = {
    repo: both.expected.repo,
    graphqlEndpoint: both.expected.graphqlEndpoint,
    apiUrl: both.expected.apiUrl
  }
  const wrong = differs('outcome', LAW_REPOSITORY, fields, owed)
  if (wrong) {
    return wrong
  }
  if (!both.expected.debug) {
    return lines.length === 0
      ? pass
      : violated(LAW_REPOSITORY, 'logged the context with debug off', {
          actual: lines,
          expected: []
        })
  }
  // One line: the context's own fields, the event replaced by a note.
  const [line, ...rest] = lines
  const logged =
    line === undefined || rest.length > 0
      ? undefined
      : (JSON.parse(line.slice('context: '.length)) as Record<string, unknown>)
  const {event, ...others} = logged ?? {}
  return (
    differs(
      'context debug lines',
      LAW_REPOSITORY,
      {count: lines.length, eventIsText: typeof event === 'string', others},
      {
        count: 1,
        eventIsText: true,
        others: {
          repo: outcome.repo,
          branch: outcome.branch,
          sha: outcome.sha,
          graphqlEndpoint: outcome.graphqlEndpoint,
          apiUrl: outcome.apiUrl,
          ref: outcome.ref
        }
      }
    ) ?? pass
  )
}

/** Whether `message` names `piece`, as a user reading the annotation sees it. */
const names = (
  piece: Piece,
  message: string,
  expected: Extract<Expected, {ok: false}>
): boolean => {
  switch (piece) {
    case 'event name': {
      return /^eventName .* is not supported$/.test(message)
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

const constructed = [
  {
    name: 'a merged pull request closes',
    enters: ['a merged pull request'],
    build: (): History =>
      base({
        run: {
          kind: 'pull_request',
          head: 'feature/x',
          number: 7,
          action: 'closed',
          merged: true
        }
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
    name: 'a release',
    enters: ['another webhook event'],
    build: (): History => base({run: {kind: 'other', eventName: 'release'}})
  },
  {
    name: 'a local pull_request run',
    enters: ['a local pull_request run'],
    build: (): History =>
      base({
        run: {
          kind: 'pull_request',
          head: 'feature/x',
          number: 7,
          action: 'opened',
          merged: false
        },
        unsetAsEmpty: false,
        faults: ['head ref unset']
      })
  },
  {
    name: 'no branch and a bad commit',
    enters: ['several pieces missing'],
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
    enters: [],
    build: (): History => base({faults: ['GITHUB_SHA malformed'], variant: 2})
  },
  {
    name: 'a local pull_request with no head',
    enters: ['no head anywhere'],
    build: (): History =>
      base({
        run: {
          kind: 'pull_request',
          head: 'feature/x',
          number: 7,
          action: 'opened',
          merged: false
        },
        unsetAsEmpty: false,
        faults: ['head ref unset', 'pull request head empty']
      })
  }
]

const LIMITS =
  'A pull_request run without GITHUB_HEAD_REF, which only a local run has, must build, but its branch and ref are not judged. code_scanning_alert runs are not generated: the docs give no GITHUB_REF for them. The decoded event is checked only for its name, and the eventName and payload debug lines are not checked. Endpoint variables are unset, empty or a valid URL. A short ref naming both a branch and a tag is resolved by GitHub, not here.'

const DECISION =
  'Decision by Andy Kenward (GitHub andykenward), 2026-12-20: the laws as stated; a branch-deleting push is about the deleted branch; the delete action runs only on pull_request, push, create, delete, workflow_dispatch, workflow_run and code_scanning_alert, and fails on every other event.'

const common = {
  histories: {
    arbitrary,
    states: constructed.flatMap(history => history.enters),
    runs: 300,
    fixedSeeds: [1, 20_261_220],
    constructed
  },
  model,
  reached: (_history: History, _trace: unknown, expected: Expected) =>
    expected.reach,
  driver
}

/** A calibration that rewrites the outcome. */
const outcomeAs =
  (change: (outcome: Outcome) => Outcome) =>
  (trace: Trace): Trace =>
    trace.map(observation =>
      observation.checkpoint === 'outcome'
        ? {...observation, value: change(observation.value as Outcome)}
        : observation
    )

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
      "For every run of pull_request, push, create, delete, workflow_dispatch or workflow_run as GitHub writes it, branch is the branch or tag the run is about: the pull request's head, the pushed, created, deleted or dispatched ref's short name, or the triggering run's head_branch; never the default branch a delete, a branch-deleting push or a workflow_run runs on.",
    authority: `.claude/rules/action-runtime.md, Branch and sha; README.md, Fork pull requests: "uses its head commit SHA and branch"; delete/README.md, Quick start: "On a delete event it deletes the deployments of the deleted branch, read from the event payload"; GitHub docs, Events that trigger workflows (GITHUB_REF per event). ${DECISION}`,
    limits: LIMITS
  },
  check: checkBranch,
  calibrations: [
    {
      name: 'deletes the default branch on a delete',
      law: LAW_BRANCH,
      history: {constructed: 'a delete of feature/x, run on main'},
      corrupt: withField('branch', 'main')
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
      'For every such run, ref names the same branch or tag as branch: branch itself, refs/heads/<branch>, or refs/tags/<branch>.',
    authority: `src/common/github/context.ts, getGitHubContextRef: "Keep ref aligned with branch … so this action resolves a consistent source branch/commit pair for deployments and comments". ${DECISION}`,
    limits: LIMITS
  },
  check: checkRef,
  calibrations: [
    {
      name: 'records the deployment on the pull request merge ref',
      law: LAW_REF,
      history: {constructed: 'a merged pull request closes'},
      corrupt: withField('ref', 'refs/pull/7/merge')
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
  check: checkCommit,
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
      "For every run that builds, repo is the owner and name GITHUB_REPOSITORY holds and the payload's repository.node_id; graphqlEndpoint and apiUrl are GITHUB_GRAPHQL_URL and GITHUB_API_URL, or api.github.com's when unset or empty; with step debug on, one debug line holds the context's fields with the event left out, and with it off, or when the context fails, none.",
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
