declare namespace NodeJS {
  /**
   * The default environment variables that GitHub sets are available to every
   * step in a workflow. See ["Default environment variables"](https://docs.github.com/en/actions/reference/workflows-and-actions/variables#default-environment-variables)
   */
  interface ProcessEnv {
    /** Set only on `pull_request` and `pull_request_target`. */
    GITHUB_HEAD_REF?: string

    /**
     * Fully formed: `refs/heads/<branch>`, `refs/tags/<tag>`, or
     * `refs/pull/<number>/merge` for a pull request.
     */
    GITHUB_REF: string

    /** The short name of `GITHUB_REF`. */
    GITHUB_REF_NAME?: string

    /** On `pull_request`, the merge commit rather than the head. */
    GITHUB_SHA: string

    GITHUB_EVENT_NAME: string

    GITHUB_EVENT_PATH?: string

    GITHUB_GRAPHQL_URL?: string

    GITHUB_API_URL?: string

    /** `owner/repo`. */
    GITHUB_REPOSITORY?: string

    /** The database id, not the GraphQL `node_id`. */
    GITHUB_REPOSITORY_ID: string

    /** Emptied at the start and end of each job. */
    RUNNER_TEMP?: string

    CLOUDFLARE_ACCOUNT_ID?: string
    CLOUDFLARE_API_TOKEN?: string

    INPUT_CLOUDFLARE_API_TOKEN?: string
    INPUT_CLOUDFLARE_ACCOUNT_ID?: string
    INPUT_CLOUDFLARE_PROJECT_NAME?: string
    INPUT_DIRECTORY?: string
    INPUT_GITHUB_TOKEN?: string
    INPUT_GITHUB_ENVIRONMENT?: string
  }
}
