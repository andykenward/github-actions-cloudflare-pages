import {describe, expect, test} from 'vitest'

import {cloudflareFacts, deploymentUrls} from '@/common/deployment.js'

const PAGES = {id: 'd-1', accountId: 'a-1', projectName: 'site'}
const WORKERS = {
  id: 'v-1',
  accountId: 'a-1',
  workerName: 'worker',
  environment: 'production' as const
}

describe(deploymentUrls, () => {
  test.each([
    {product: 'Pages', cloudflare: PAGES},
    {product: 'Workers', cloudflare: WORKERS}
  ])(
    'labels a $product deployment URL and branch URL apart',
    ({cloudflare}) => {
      expect(
        deploymentUrls({
          url: 'https://a.example',
          alias: 'https://b.example',
          cloudflare
        })
      ).toStrictEqual([
        ['Preview URL', 'https://a.example'],
        ['Branch Preview URL', 'https://b.example']
      ])
    }
  )

  test('shows a Workers URL once when it is also the branch URL', () => {
    expect(
      deploymentUrls({
        url: 'https://a.example',
        alias: 'https://a.example',
        cloudflare: WORKERS
      })
    ).toStrictEqual([['URL', 'https://a.example']])
  })

  test('keeps both Pages labels when the URLs are the same', () => {
    // Workflows may read the comment for them, as before Workers support.
    expect(
      deploymentUrls({
        url: 'https://a.example',
        alias: 'https://a.example',
        cloudflare: PAGES
      })
    ).toStrictEqual([
      ['Preview URL', 'https://a.example'],
      ['Branch Preview URL', 'https://a.example']
    ])
  })
})

describe(cloudflareFacts, () => {
  test('describes a Pages deployment by its project', () => {
    expect(
      cloudflareFacts({id: 'd-1', accountId: 'a-1', projectName: 'site'})
    ).toStrictEqual({
      product: 'Cloudflare Pages',
      nameLabel: 'Project',
      name: 'site',
      logUrl: 'https://dash.cloudflare.com/a-1/pages/view/site/d-1',
      sameUrlShownOnce: false
    })
  })

  test('describes a Workers deployment by its Worker', () => {
    expect(
      cloudflareFacts({
        id: 'v-1',
        accountId: 'a-1',
        workerName: 'worker',
        environment: 'production'
      })
    ).toStrictEqual({
      product: 'Cloudflare Workers',
      nameLabel: 'Worker',
      name: 'worker',
      logUrl:
        'https://dash.cloudflare.com/a-1/workers/services/view/worker/production',
      sameUrlShownOnce: true
    })
  })
})
