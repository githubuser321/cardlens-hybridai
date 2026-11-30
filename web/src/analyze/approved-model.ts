import { openCloudImprovement } from '../ui/demo-entry';
import { CloudDeliveryError } from '../compliance/cloud-outcome';
import { CloudNotSentError, KEPT_ON_DEVICE_MESSAGE } from '../compliance/errors';
import type { TextModel } from './gated-model';

const CLOUD_REQUEST_TIMEOUT_MS = 30_000;

const SAFE_CODES = new Set([
  'fetch-error', 'request-error', 'response-error', 'api-not-enabled', 'invalid-content',
  'app-check/recaptcha-error', 'appCheck/recaptcha-error', 'appCheck/fetch-status-error',
  'appCheck/fetch-network-error', 'appCheck/fetch-parse-error', 'appCheck/throttled',
  'app-check/fetch-status-error', 'app-check/fetch-network-error',
]);

class ProcessingError extends CloudDeliveryError {
  constructor(delivery: 'failed-before-send' | 'unknown', readonly detail: string) {
    super(delivery);
  }
}

function safeCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string' && SAFE_CODES.has(code.replace(/^AI\//i, ''))) return code;
  }
  // The App Check wrapper may keep only a code suffix. Never expose its message.
  const suffix = error instanceof Error ? error.message.match(/ \(([a-zA-Z-]+\/[a-z-]+)\)$/)?.[1] : undefined;
  return suffix && SAFE_CODES.has(suffix) ? suffix : null;
}

export function cloudProcessingDetail(error: CloudDeliveryError): string {
  return error instanceof ProcessingError ? error.detail : error.message;
}

/** Authorize one immutable batch, or the final prompt when it first becomes available. */
export function createApprovedModel(options: {
  batch?: readonly string[];
  ask(preview: string): Promise<boolean>;
  blockReason(approved: boolean): string | null;
  openHybrid(): Promise<{
    generateContent(prompt: string, signal?: AbortSignal): ReturnType<TextModel['generateContent']>;
  }>;
  timeoutMs?: number;
  onProcessing?(): void;
}): TextModel {
  const batch = options.batch?.slice();
  let next = 0;
  let approval: Promise<boolean> | undefined;
  let hybrid: ReturnType<typeof options.openHybrid> | undefined;
  let timedOut = false;
  function checkGate(approved = false): void {
    const reason = options.blockReason(approved);
    if (reason !== null) throw new CloudNotSentError(reason);
  }
  return {
    async generateContent(prompt) {
      if (timedOut) throw new CloudNotSentError('The previous request timed out. This request was blocked.');
      checkGate();
      const approvedPrompt = batch ? batch[next] : next === 0 ? prompt : undefined;
      if (approvedPrompt !== prompt) {
        throw new CloudDeliveryError('failed-before-send');
      }
      next += 1;
      approval ??= openCloudImprovement({ prompts: batch ?? [prompt], ask: options.ask });
      if (!await approval) throw new CloudNotSentError(KEPT_ON_DEVICE_MESSAGE);
      checkGate(true);
      options.onProcessing?.();
      const controller = new AbortController();
      let delivery: 'failed-before-send' | 'unknown' = 'failed-before-send';
      const process = async () => {
        try {
          hybrid ??= options.openHybrid();
          const model = await hybrid;
          controller.signal.throwIfAborted();
          checkGate(true);
          delivery = 'unknown';
          return await model.generateContent(approvedPrompt, controller.signal);
        } catch (error) {
          if (error instanceof CloudNotSentError) throw error;
          const failure = new CloudDeliveryError(delivery);
          const code = safeCode(error);
          throw new ProcessingError(delivery, code ? `${failure.message} (${code})` : failure.message);
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new ProcessingError(delivery, delivery === 'unknown'
            ? 'Cloud AI timed out. Delivery could not be confirmed.'
            : 'Cloud AI timed out before submitting the prompt.'));
          controller.abort();
        }, options.timeoutMs ?? CLOUD_REQUEST_TIMEOUT_MS);
      });
      try {
        return await Promise.race([process(), deadline]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
