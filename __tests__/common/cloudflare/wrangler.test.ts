import * as Schema from 'effect/Schema'
import {describe, expect, test} from 'vitest'

import {wranglerEntry} from '@/common/cloudflare/wrangler.js'
import {wranglerOutput} from '@/fixtures/wrangler-workers.js'

/** Accepts the entry of type `wanted`, as each command's decoder does. */
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({type: Schema.Literal('wanted'), id: Schema.String})
  )
)

describe(wranglerEntry, () => {
  /** The wanted entry, after wrangler's session line. */
  const output = wranglerOutput({type: 'wanted', version: 1, id: 'id'})

  test.each([
    {title: 'the entry among others', output},
    {
      title: 'an entry after a Windows line ending',
      output: output.replace('\n', '\r\n')
    },
    {
      title: 'an entry after a line that is not JSON',
      output: `{not json\n${output}`
    }
  ])('returns $title', ({output: contents}) => {
    expect.assertions(1)
    expect(wranglerEntry(contents, decode)).toStrictEqual({
      type: 'wanted',
      id: 'id'
    })
  })

  test.each(['', wranglerOutput()])(
    'returns undefined when there is none: %j',
    contents => {
      expect.assertions(1)
      expect(wranglerEntry(contents, decode)).toBeUndefined()
    }
  )
})
