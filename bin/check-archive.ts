import assert from 'node:assert/strict'
import {execSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

/**
 * The repo has three published actions (deploy, delete, workers) and one
 * composite action its workflows call through $/; a few more are fine, a
 * hundred means the pathspec matched something it shouldn't.
 */
const ACTION_COUNT_MAX = 10
/** The archive holds a few dozen paths; tar's listing of it is far smaller. */
const LISTING_SIZE_MAX = 16_777_216

/** `main`, `pre` and `post` under `runs:` name the files a JavaScript action runs. */
const RUNS_FILE = /^\s+(?:main|pre|post):\s*['"]?([^'"\s#]+)/gmu

/**
 * Every path an action needs that the archive lacks: the action.yml itself,
 * and each file its `runs` section names, resolved from the action's folder.
 * An empty list means the archive can run every action.
 */
export function archiveProblems(
  archived: ReadonlySet<string>,
  actions: ReadonlyArray<{readonly file: string; readonly content: string}>
): string[] {
  assert.ok(actions.length > 0, 'no action.yml to check')
  assert.ok(actions.length <= ACTION_COUNT_MAX)

  const needed = actions.flatMap(({file, content}) => [
    file,
    ...[...content.matchAll(RUNS_FILE)].map(([, target = '']) => {
      // The pattern's one group always captures a non-empty path.
      assert.notEqual(target, '')
      return path.posix.normalize(
        path.posix.join(path.posix.dirname(file), target)
      )
    })
  ])
  const missing = needed.filter(file => !archived.has(file))

  assert.ok(missing.length <= needed.length)
  return missing
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // GitHub builds its archive with git archive, honouring export-ignore the
  // same way, including on folders, which per-file attributes would miss.
  const listing = execSync(
    'git archive --worktree-attributes --format=tar HEAD | tar -t',
    {
      encoding: 'utf8',
      maxBuffer: LISTING_SIZE_MAX
    }
  )
  const archived = new Set(listing.split('\n').filter(Boolean))
  const files = execSync(
    "git ls-files -- ':(glob)action.yml' ':(glob)*/action.yml' ':(glob).github/actions/*/action.yml'",
    {encoding: 'utf8'}
  )
    .split('\n')
    .filter(Boolean)
  const actions = files.map(file => ({
    file,
    content: fs.readFileSync(file, 'utf8')
  }))

  const missing = archiveProblems(archived, actions)
  if (missing.length > 0) {
    throw new Error(
      `The archive the Actions runner downloads lacks:\n${missing.map(file => `  ${file}`).join('\n')}\nPut them back with -export-ignore in .gitattributes.`
    )
  }
  process.stdout.write(
    `The archive has all ${actions.length} actions and the files they run (${archived.size} paths).\n`
  )
}
