import type {WorkflowEvent} from './types.js'

/**
 * Whether the run's commit is in another repository, or in one that no longer
 * exists. Its branch name is then the fork's to choose, and can be the name of
 * a branch here. Compared by id: `head.repo.fork` is also true for a pull
 * request inside a repository that is itself a fork.
 */
export const isForkEvent = ({eventName, payload}: WorkflowEvent): boolean =>
  (eventName === 'pull_request' &&
    payload.pull_request.head.repo?.id !== payload.repository.id) ||
  (eventName === 'workflow_run' &&
    payload.workflow_run.head_repository?.id !== payload.repository.id)
