import fs from 'node:fs'
import path from 'node:path'

import {describe, expect, test} from 'vitest'

/**
 * `docs/architecture.md` describes `src/` in diagrams and a module index.
 * These tests fail when the two drift apart structurally — a module or
 * service added, renamed or removed without the doc following. They can't
 * tell that a flow changed inside a module; that is the author's to update.
 */

const ROOT = path.resolve(import.meta.dirname, '../..')
const DOC_PATH = 'docs/architecture.md'
const DOC = fs.readFileSync(path.join(ROOT, DOC_PATH), 'utf8')

/** Every module in `src/`: no mocks, no ambient declarations. */
const sourceModules = (): Array<string> =>
  fs
    .readdirSync(path.join(ROOT, 'src'), {recursive: true, encoding: 'utf8'})
    .map(file => path.posix.join('src', file.split(path.sep).join('/')))
    .filter(
      file =>
        file.endsWith('.ts') &&
        !file.endsWith('.d.ts') &&
        !file.includes('/__mocks__/')
    )
    .toSorted()

/** `src/…` file paths the doc names, in backticks. */
const documentedPaths = (): Array<string> =>
  [
    ...new Set(
      [...DOC.matchAll(/`(src\/[\w./-]+\.(?:ts|graphql))`/g)].map(
        ([, file]) => file ?? ''
      )
    )
  ].toSorted()

/** The `Context.Service` classes declared in `src/`. */
const serviceNames = (): Array<string> =>
  sourceModules()
    .flatMap(file => [
      ...fs
        .readFileSync(path.join(ROOT, file), 'utf8')
        .matchAll(/class (\w+) extends Context\.Service</g)
    ])
    .map(([, name]) => name ?? '')
    .toSorted()

describe('docs/architecture.md', () => {
  test('finds the modules and services it checks', () => {
    expect.assertions(3)

    // Guards the tests below against passing on an empty list.
    expect(sourceModules().length).toBeGreaterThan(30)
    expect(documentedPaths().length).toBeGreaterThan(30)
    expect(serviceNames()).toContain('GitHubContext')
  })

  test('names every module in src/', () => {
    expect.assertions(1)

    const documented = new Set(documentedPaths())

    expect(sourceModules().filter(file => !documented.has(file))).toStrictEqual(
      []
    )
  })

  test('names only paths that exist', () => {
    expect.assertions(1)

    expect(
      documentedPaths().filter(file => !fs.existsSync(path.join(ROOT, file)))
    ).toStrictEqual([])
  })

  test('names every service', () => {
    expect.assertions(1)

    expect(serviceNames().filter(name => !DOC.includes(name))).toStrictEqual([])
  })
})
