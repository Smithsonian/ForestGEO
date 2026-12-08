const HTTP_SERVER_ERROR_FLOOR = 500;
const NETWORK_FAILURE_ERROR_NAME = 'TypeError';

export const UPLOAD_REQUEST_MAX_RETRIES = 3;
export const UPLOAD_RETRY_BASE_DELAY_MS = 1000;
export const UPLOAD_RETRY_JITTER_MS = 1000;
export const UPLOAD_CONNECTION_LOST_MESSAGE = 'The connection to the server was lost.';

export function uploadConnectionLostMessage(activity: string): string {
  return `The connection to the server was lost while ${activity}; check the connection and start the upload again.`;
}

/** A request that never reached the server, or whose answer never fully arrived. */
export class UploadConnectionLostError extends Error {
  constructor(message: string = UPLOAD_CONNECTION_LOST_MESSAGE, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UploadConnectionLostError';
  }
}

/** Browsers report a dropped connection, before or during the response, as a TypeError whose text differs per browser. */
export function isNetworkFailure(error: unknown): boolean {
  return error instanceof Error && error.name === NETWORK_FAILURE_ERROR_NAME;
}

export function uploadRetryDelayMs(retryCount: number): number {
  return UPLOAD_RETRY_BASE_DELAY_MS * 2 ** retryCount + Math.random() * UPLOAD_RETRY_JITTER_MS;
}

export interface TransientRetryOptions {
  /** Checked before every repeat and again after its wait; a repeat is never sent once it is false. */
  canContinue: () => boolean;
  /** The message of the error thrown when the connection stays lost. */
  connectionLostMessage: string;
}

/**
 * Sends a request that is safe to repeat. A dropped connection (see isNetworkFailure) or a 5xx answer is repeated with
 * the upload's backoff. When the attempts run out, a lost connection throws UploadConnectionLostError and a 5xx answer
 * is returned for the caller to read as it always has. Any other error, an AbortError included, is thrown at once.
 */
export async function sendWithTransientRetry(send: () => Promise<Response>, options: TransientRetryOptions): Promise<Response> {
  for (let retryCount = 0; ; retryCount++) {
    let response: Response | null = null;
    let connectionFailure: unknown = null;
    try {
      response = await send();
    } catch (error: unknown) {
      if (!isNetworkFailure(error)) throw error;
      connectionFailure = error;
    }

    const isTransient = response === null || response.status >= HTTP_SERVER_ERROR_FLOOR;
    const mayRepeat = retryCount < UPLOAD_REQUEST_MAX_RETRIES && options.canContinue();
    if (isTransient && mayRepeat) {
      await new Promise(resolve => setTimeout(resolve, uploadRetryDelayMs(retryCount)));
      if (options.canContinue()) continue;
    }
    if (response === null) throw new UploadConnectionLostError(options.connectionLostMessage, { cause: connectionFailure });
    return response;
  }
}
