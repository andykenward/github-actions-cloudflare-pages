import {appendFile} from 'node:fs/promises'

import {WRANGLER_OUTPUT_FILE_PATH} from '@/common/cloudflare/wrangler.js'

/** The `execFileAsync` options a wrangler mock reads. */
export type ExecFileOptions = {env: NodeJS.ProcessEnv}

/** Appends `contents` to wrangler's output file, then succeeds with `stdout`. */
const appendingWrangler =
  (contents: string, stdout: string) =>
  async (
    _file: string,
    _args: ReadonlyArray<string>,
    {env}: ExecFileOptions
  ) => {
    await appendFile(env[WRANGLER_OUTPUT_FILE_PATH] ?? '', contents)
    return {stdout, stderr: ''}
  }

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
    return appendingWrangler(
      `${JSON.stringify({type: 'pages-deploy-detailed', version: 1, deployment_id: deploymentId})}\n`,
      'success'
    )(file, args, options)
  }

/**
 * An `execFileAsync` that behaves like wrangler: appends `contents` to
 * `WRANGLER_OUTPUT_FILE_PATH`, then succeeds with `stdout`. Typed `never`
 * to pass as `execFileAsync`'s implementation, which returns a
 * `PromiseWithChild` no mock has.
 */
export const wranglerWriting = (contents: string, stdout = 'success'): never =>
  appendingWrangler(contents, stdout) as never
