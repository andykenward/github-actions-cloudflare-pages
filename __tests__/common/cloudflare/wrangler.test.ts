import * as Schema from 'effect/Schema'
import {describe, expect, test} from 'vitest'

import {wranglerEntry} from '@/common/cloudflare/wrangler.js'

const line = (entry: object): string => `${JSON.stringify(entry)}\n`

/** Accepts the entry of type `wanted`, as each command's decoder does. */
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({type: Schema.Literal('wanted'), id: Schema.String})
  )
)

describe(wranglerEntry, () => {
  const other = line({type: 'wrangler-session', version: 1})
  const wanted = line({type: 'wanted', version: 1, id: 'id'})

  test.each([
    {title: 'the entry among others', output: other + wanted},
    {
      title: 'an entry after a Windows line ending',
      output: other.replace('\n', '\r\n') + wanted
    },
    {
      title: 'an entry after a line that is not JSON',
      output: `{not json\n${wanted}`
    }
  ])('returns $title', ({output}) => {
    expect.assertions(1)
    expect(wranglerEntry(output, decode)).toStrictEqual({
      type: 'wanted',
      id: 'id'
    })
  })

  test.each(['', other])('returns undefined when there is none: %j', output => {
    expect.assertions(1)
    expect(wranglerEntry(output, decode)).toBeUndefined()
  })
})
