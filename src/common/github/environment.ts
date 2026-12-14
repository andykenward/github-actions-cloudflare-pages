import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

import type {GetDeployTargetQuery} from '@/gql/graphql.js'

import type {GitHubGraphQLError} from './api/client.js'

import {formatGraphqlErrors} from './api/client.js'

const PREFIX = `GitHub Environment:`

// oxlint-disable-next-line unicorn/throw-new-error
class EnvironmentError extends Schema.TaggedError<
  EnvironmentError,
  {readonly brand: unique symbol}
>()('EnvironmentError', {message: Schema.String}) {}

/** An existing GitHub Environment, and the ref to create the deployment on. */
export interface Environment {
  readonly id: string
  readonly name: string
  readonly refId: string
}

const isEnvironmentNotFound = (error: GitHubGraphQLError): boolean =>
  error.type === 'NOT_FOUND' &&
  error.path?.join('.') === 'repository.environment'

/**
 * The environment `name` from GitHub's answer, failing with a message that
 * asks the user to create it when it doesn't exist — the `GITHUB_TOKEN` is
 * not permitted to create environments. `errors` are the answer's errors that
 * aren't the pull request lookup's.
 * @see {@link https://docs.github.com/en/actions/security-guides/automatic-token-authentication#granting-additional-permissions | Granting additional permissions}
 */
export const environmentFromResponse = Effect.fn('environmentFromResponse')(
  function* (
    name: string,
    repository: GetDeployTargetQuery['repository'] | undefined,
    errors: ReadonlyArray<GitHubGraphQLError>
  ): Effect.fn.Return<Environment, EnvironmentError> {
    // GitHub reports an environment that doesn't exist as a NOT_FOUND error at
    // its path, alongside `environment: null` — which the next check reports.
    if (errors.some(error => !isEnvironmentNotFound(error))) {
      return yield* new EnvironmentError({
        message: `${PREFIX} Errors - ${formatGraphqlErrors(errors)}`
      })
    }

    const environment = repository?.environment
    if (!environment) {
      return yield* new EnvironmentError({
        message: `${PREFIX} Not created for ${name}`
      })
    }

    const refId = repository.ref?.id
    if (!refId) {
      return yield* new EnvironmentError({
        message: `${PREFIX} No ref id ${name}`
      })
    }

    return {id: environment.id, name: environment.name, refId}
  }
)
