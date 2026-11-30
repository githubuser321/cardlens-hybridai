/** How a model attempt ended, from the reader's point of view. */
export type CallOutcome = 'ok' | 'declined' | 'failed' | 'blocked';

export const CLOUD_FAILED_ALERT =
  "Cloud analysis isn't available right now, so we used on-device rules.";

/** Keep statement text out of a disclosure, and cap runaway error strings. */
export function safeTechnicalDetail(raw: string, secret = ''): string {
  if (secret && raw.includes(secret)) {
    return 'The model call failed. The error text was hidden so it could not echo your statement.';
  }
  if (raw.length > 500) {
    return `${raw.slice(0, 500)}…`;
  }
  return raw;
}

export type Delivery = 'local' | 'sent' | 'declined' | 'blocked' | 'failed-before-send' | 'unknown';

export class CloudDeliveryError extends Error {
  constructor(readonly delivery: 'failed-before-send' | 'unknown') {
    super(delivery === 'unknown'
      ? 'Cloud AI did not finish. Delivery could not be confirmed.'
      : 'Cloud AI could not start. This request was not sent.');
  }
}
