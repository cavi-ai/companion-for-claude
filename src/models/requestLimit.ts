/** Longest a request about models, prices or a connection may take; a slower one counts as failed. */
export const METADATA_REQUEST_LIMIT_MS = 20_000;

/** The request got no answer within the limit. */
export class RequestLimitError extends Error {
  constructor() {
    super(`No answer within ${METADATA_REQUEST_LIMIT_MS / 1000} seconds.`);
    this.name = "RequestLimitError";
  }
}

/** Settles with the request, or rejects at the limit; an answer after that is ignored. */
export function withinRequestLimit<T>(request: Promise<T>): Promise<T> {
  let timer: number;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(() => reject(new RequestLimitError()), METADATA_REQUEST_LIMIT_MS);
  });
  return Promise.race([request, limit]).finally(() => window.clearTimeout(timer));
}
