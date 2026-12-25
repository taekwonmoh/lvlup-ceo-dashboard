export class CrmError extends Error {
  status: number;
  code: string;
  /** Optional structured context (e.g. a gateway decline/error code). Never serialized to clients. */
  details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

/** The price on the screen is not the price on file any more. */
export function priceMoved(now = ''): CrmError {
  return new CrmError(409, 'price_changed', `The price changed since you looked.${now ? ` It is ${now} now.` : ''} Nothing was saved. Check it and try again.`);
}
