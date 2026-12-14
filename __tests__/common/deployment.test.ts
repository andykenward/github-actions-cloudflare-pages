import {describe, expect, test} from 'vitest'

import {deploymentUrls} from '@/common/deployment.js'

describe(deploymentUrls, () => {
  test('labels a deployment URL and a branch URL apart', () => {
    expect(
      deploymentUrls({url: 'https://a.example', alias: 'https://b.example'})
    ).toStrictEqual([
      ['Preview URL', 'https://a.example'],
      ['Branch Preview URL', 'https://b.example']
    ])
  })

  test('shows a URL once when it is also the branch URL', () => {
    expect(
      deploymentUrls({url: 'https://a.example', alias: 'https://a.example'})
    ).toStrictEqual([['URL', 'https://a.example']])
  })
})
