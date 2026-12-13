export const INPUT_KEY_CLOUDFLARE_ACCOUNT_ID = 'cloudflare-account-id'
export const INPUT_KEY_CLOUDFLARE_API_TOKEN = 'cloudflare-api-token'
export const INPUT_KEY_CLOUDFLARE_ENVIRONMENT = 'cloudflare-environment'
export const INPUT_KEY_CLOUDFLARE_PRODUCT = 'cloudflare-product'
export const INPUT_KEY_CLOUDFLARE_WORKER_NAME = 'cloudflare-worker-name'
export const INPUT_KEY_CLOUDFLARE_PROJECT_NAME = 'cloudflare-project-name'
export const INPUT_KEY_DIRECTORY = 'directory'
export const INPUT_KEY_GITHUB_ENVIRONMENT = 'github-environment'
export const INPUT_KEY_GITHUB_TOKEN = 'github-token'
export const INPUT_KEY_PR_NUMBER = 'pr-number'
export const INPUT_KEY_WORKING_DIRECTORY = 'working-directory'
export const INPUT_KEY_KEEP_LATEST = 'keep-latest'
export const INPUT_KEY_WRANGLER_VERSION = 'wrangler-version'
export const INPUT_KEY_BRANCH = 'branch'
export const INPUT_KEY_WRANGLER_COMMENT_OUTPUT = 'wrangler-comment-output'

export const INPUT_KEYS_REQUIRED = [
  INPUT_KEY_CLOUDFLARE_ACCOUNT_ID,
  INPUT_KEY_CLOUDFLARE_API_TOKEN,
  INPUT_KEY_CLOUDFLARE_ENVIRONMENT,
  INPUT_KEY_CLOUDFLARE_PROJECT_NAME,
  INPUT_KEY_DIRECTORY,
  INPUT_KEY_GITHUB_ENVIRONMENT,
  INPUT_KEY_GITHUB_TOKEN,
  INPUT_KEY_KEEP_LATEST
] as const
