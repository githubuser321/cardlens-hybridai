import { getCardLensModels, getHybridModels } from '../firebase';
import type { InsightsModel } from '../insights/create-insights';

/** On-device insights. Pass only the redacted aggregate. */
export function firebaseOnDeviceInsightsModel(): InsightsModel {
  return {
    async generateContent(prompt: string) {
      const { redactedAggregates } = getCardLensModels();
      const result = await redactedAggregates.generateContent(prompt);
      return {
        text: result.response.text(),
        inferenceSource: result.response.inferenceSource,
      };
    },
  };
}

/** Hybrid insights. Caller must already have consent for this exact aggregate. */
export async function firebaseHybridInsightsModel() {
  const { redactedAggregates } = await getHybridModels();
  return {
    async generateContent(prompt: string, signal?: AbortSignal) {
      const result = await redactedAggregates.generateContent(prompt, { signal });
      const { inferenceSource } = result.response;
      try {
        return { text: result.response.text(), inferenceSource };
      } catch {
        // The SDK reported the source even though the response text is unusable.
        return { text: '', inferenceSource };
      }
    },
  };
}
