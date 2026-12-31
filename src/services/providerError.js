/**
 * Error from a delivery provider (Brevo email, Firebase push).
 * `code` is a short machine code; `permanent: true` means retrying will not help (e.g. no address).
 */
export class ProviderError extends Error {
  constructor(message, { code = 'PROVIDER_ERROR', permanent = false } = {}) {
    super(message);
    this.code = code;
    this.permanent = permanent;
  }
}
