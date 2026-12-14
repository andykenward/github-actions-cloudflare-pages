/**
 * Entries wrangler wrote to its output file in a live run (2026-12-13,
 * wrangler 4.171.0 unless noted), with the account's `workers.dev`
 * subdomain replaced by `example` and the log path dropped.
 */

const SESSION = {
  type: 'wrangler-session',
  version: 1,
  wrangler_version: '4.171.0',
  timestamp: '2026-12-13T19:14:46.167Z'
}

/** `wrangler preview --name=feature/x --tag=…`. */
export const PREVIEW_ENTRY = {
  type: 'preview',
  version: 1,
  worker_name: 'gha-pages-spike',
  preview_id: '08a85d437dc54c4cae54121c024faaac',
  preview_name: 'feature/x',
  preview_slug: 'feature-x',
  preview_urls: ['https://feature-x-gha-pages-spike.example.workers.dev'],
  deployment_id: '3bf3e78f-2dfe-42fc-a499-b58c3f4d7917',
  deployment_urls: ['https://3bf3e78f-gha-pages-spike.example.workers.dev'],
  timestamp: '2026-12-13T19:14:52.957Z'
}

/** wrangler 4.135.0's `preview` entry, which has no `worker_name`. */
export const PREVIEW_ENTRY_4_135_0 = {
  type: 'preview',
  version: 1,
  preview_id: '398b0ea6c83942dc8c4f8fffc8dc14b6',
  preview_name: 'old/z',
  preview_slug: 'old-z',
  preview_urls: ['https://old-z-gha-pages-spike.example.workers.dev'],
  deployment_id: '149b96f6-64a6-4c0e-ae2d-2defd5bb125d',
  deployment_urls: ['https://149b96f6-gha-pages-spike.example.workers.dev'],
  timestamp: '2026-12-13T19:16:39.587Z'
}

/** `wrangler deploy --tag=…`. */
export const DEPLOY_ENTRY = {
  type: 'deploy',
  version: 1,
  worker_name: 'gha-pages-spike',
  worker_tag: '99ecd11a8dd54a579e3eff169ae9b0bc',
  version_id: '52be4293-2262-49cc-b721-9bbd4a663001',
  targets: ['https://gha-pages-spike.example.workers.dev'],
  worker_name_overridden: false,
  bundle_size: {raw_bytes: 443, gzip_bytes: 298},
  timestamp: '2026-12-13T19:15:15.304Z'
}

/** The output file contents for `entries`, after the session line. */
export const wranglerOutput = (...entries: Array<object>): string =>
  [SESSION, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join('')
