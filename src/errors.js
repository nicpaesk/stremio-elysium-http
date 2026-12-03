export class AddonError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.name = 'AddonError';
    this.code = code;
    this.status = status;
  }
}

export function publicError(error) {
  return error instanceof AddonError
    ? { code: error.code, message: error.message, status: error.status,
      ...(Number.isSafeInteger(error.retryAfter) && error.retryAfter > 0 && error.retryAfter <= 3600 ? { retryAfter: error.retryAfter } : {}) }
    : { code: 'INTERNAL_ERROR', message: 'The add-on could not complete this request.', status: 500 };
}
