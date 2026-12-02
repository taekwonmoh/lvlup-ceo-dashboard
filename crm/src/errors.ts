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
