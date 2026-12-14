/** An error carrying the HTTP status the API should answer with. Its own
 * module so the settings and store layers can throw one without importing
 * the workflow code that also depends on them. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}
