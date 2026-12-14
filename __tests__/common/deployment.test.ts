import {describe, expect, test} from 'vitest'

import {cloudflareFacts, deploymentUrls} from '@/common/deployment.js'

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

describe(cloudflareFacts, () => {
  test('describes a Pages deployment by its project', () => {
    expect(
      cloudflareFacts({id: 'd-1', accountId: 'a-1', projectName: 'site'})
    ).toStrictEqual({
      product: 'Cloudflare Pages',
      nameLabel: 'Project',
      name: 'site',
      logUrl: 'https://dash.cloudflare.com/a-1/pages/view/site/d-1'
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
        'https://dash.cloudflare.com/a-1/workers/services/view/worker/production'
    })
  })
})
