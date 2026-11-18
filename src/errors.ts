/** Error with a stable machine-readable code. Returned to agents as a tool error. */
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
