/**
 * Ends a workflow, or refuses an update, with an error type callers can match.
 * The workflow adapter turns it into a non-retryable Temporal failure.
 */
export class WorkflowFailure extends Error {
  constructor(
    message: string,
    readonly type: string,
  ) {
    super(message);
    this.name = 'WorkflowFailure';
  }
}
