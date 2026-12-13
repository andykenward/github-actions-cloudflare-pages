import {readFileSync} from 'node:fs'
import {appendFile} from 'node:fs/promises'

import {WRANGLER_OUTPUT_FILE_PATH} from '@/common/cloudflare/deployment/wrangler.js'

/** The `execFileAsync` options a wrangler mock reads. */
export type ExecFileOptions = {env: NodeJS.ProcessEnv}

/**
 * An `execFileAsync` that behaves like wrangler: appends a
 * `pages-deploy-detailed` entry to `WRANGLER_OUTPUT_FILE_PATH`, then succeeds.
 * `onOutputFile` receives the file's path.
 */
export const wranglerReporting =
  (deploymentId: string, onOutputFile: (file: string) => void) =>
  async (
    file: string,
    args: ReadonlyArray<string>,
    options: ExecFileOptions
  ) => {
    onOutputFile(options.env[WRANGLER_OUTPUT_FILE_PATH] ?? '')
    return wranglerWriting(
      `${JSON.stringify({type: 'pages-deploy-detailed', version: 1, deployment_id: deploymentId})}\n`
    )(file, args, options)
  }

/**
 * An `execFileAsync` that behaves like wrangler writing `output` (lines of
 * ND-JSON, such as a `__fixtures__/wrangler/` file) to its output file, then
 * succeeding with `stdout`.
 */
export const wranglerWriting =
  (output: string, stdout = 'success') =>
  async (
    _file: string,
    _args: ReadonlyArray<string>,
    {env}: ExecFileOptions
  ) => {
    await appendFile(env[WRANGLER_OUTPUT_FILE_PATH] ?? '', output)
    return {stdout, stderr: ''}
  }

/** The contents of `__fixtures__/wrangler/<name>.output.jsonl`. */
export const wranglerFixture = (name: string): string =>
  readFileSync(`__fixtures__/wrangler/${name}.output.jsonl`, 'utf8')
