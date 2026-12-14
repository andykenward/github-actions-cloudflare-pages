import {describe, expect, test} from 'vitest'

import {archiveProblems} from '../../bin/check-archive.js'

const ROOT_ACTION = {
  file: 'action.yml',
  content: "runs:\n  using: node24\n  main: 'dist/deploy/index.js'\n"
}
const SUB_ACTION = {
  file: 'delete/action.yml',
  content: 'runs:\n  using: node24\n  main: ../dist/delete/index.js\n'
}

describe(archiveProblems, () => {
  test('passes when every action and the file it runs are archived', () => {
    expect.assertions(1)

    const archived = new Set([
      'action.yml',
      'delete/action.yml',
      'dist/deploy/index.js',
      'dist/delete/index.js'
    ])

    expect(archiveProblems(archived, [ROOT_ACTION, SUB_ACTION])).toStrictEqual(
      []
    )
  })

  test("resolves a sub-action's main from its own folder", () => {
    expect.assertions(1)

    const archived = new Set([
      'delete/action.yml',
      'delete/dist/delete/index.js'
    ])

    expect(archiveProblems(archived, [SUB_ACTION])).toStrictEqual([
      'dist/delete/index.js'
    ])
  })

  test('reports a missing action.yml and its pre and post files', () => {
    expect.assertions(1)

    const action = {
      file: 'workers/action.yml',
      content:
        'runs:\n  using: node24\n  pre: ../dist/pre.js\n  main: ../dist/workers/index.js\n  post: ../dist/post.js # cleanup\n'
    }

    expect(
      archiveProblems(new Set(['dist/workers/index.js']), [action])
    ).toStrictEqual(['workers/action.yml', 'dist/pre.js', 'dist/post.js'])
  })

  test('fails on an empty action list', () => {
    expect.assertions(1)

    expect(() => archiveProblems(new Set(), [])).toThrow('no action.yml')
  })
})
