import { openCloudImprovement } from '../ui/demo-entry';
import { CloudDeliveryError } from '../compliance/cloud-outcome';
import { CloudNotSentError, KEPT_ON_DEVICE_MESSAGE } from '../compliance/errors';
import type { TextModel } from './gated-model';

/** Authorize one immutable batch, or the final prompt when it first becomes available. */
export function createApprovedModel(options: {
  batch?: readonly string[];
  ask(preview: string): Promise<boolean>;
  blockReason(approved: boolean): string | null;
  openHybrid(): Promise<TextModel>;
}): TextModel {
  const batch = options.batch?.slice();
  let next = 0;
  let approval: Promise<boolean> | undefined;
  let hybrid: Promise<TextModel> | undefined;
  function checkGate(approved = false): void {
    const reason = options.blockReason(approved);
    if (reason !== null) throw new CloudNotSentError(reason);
  }
  return {
    async generateContent(prompt) {
      checkGate();
      const approvedPrompt = batch ? batch[next] : next === 0 ? prompt : undefined;
      if (approvedPrompt !== prompt) {
        throw new CloudDeliveryError('failed-before-send');
      }
      next += 1;
      approval ??= openCloudImprovement({ prompts: batch ?? [prompt], ask: options.ask });
      if (!await approval) throw new CloudNotSentError(KEPT_ON_DEVICE_MESSAGE);
      checkGate(true);
      let model: TextModel;
      try {
        hybrid ??= options.openHybrid();
        model = await hybrid;
      } catch {
        throw new CloudDeliveryError('failed-before-send');
      }
      checkGate(true);
      try {
        return await model.generateContent(approvedPrompt);
      } catch {
        throw new CloudDeliveryError('unknown');
      }
    },
  };
}
