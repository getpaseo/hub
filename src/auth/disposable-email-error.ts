export class DisposableEmailError extends Error {
  constructor() {
    super("Disposable email addresses are not allowed");
    this.name = "DisposableEmailError";
  }
}

/**
 * Server functions are bundled apart from the composition root that throws this error, so
 * `instanceof` can fail across that boundary. Match the stable `name` instead, as the operator and
 * billing server functions do.
 */
export function isDisposableEmailError(error: unknown): error is Error {
  return error instanceof Error && error.name === "DisposableEmailError";
}
