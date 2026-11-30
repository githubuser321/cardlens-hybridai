import type { Delivery } from './compliance/cloud-outcome';
import type { InferenceSourceTag } from './inference-source';
import type { RedactionReport } from './redact/redact';

export type CloudPurpose = 'categorization' | 'insights' | 'scan';

export interface CloudLogEntry {
  id: string;
  at: string;
  purpose: CloudPurpose;
  inferenceSource: InferenceSourceTag;
  sentToCloud: boolean;
  delivery?: Delivery;
  report: RedactionReport;
  payloadText: string;
  note: string;
  imagePreviewUrl: string | null;
}

export interface CloudLogInput {
  purpose: CloudPurpose;
  inferenceSource: InferenceSourceTag;
  sentToCloud: boolean;
  delivery?: Delivery;
  report: RedactionReport;
  payloadText: string;
  note: string;
  imagePreviewUrl?: string | null;
  at?: string;
}

export interface CloudLog {
  list(): readonly CloudLogEntry[];
  record(input: CloudLogInput): CloudLogEntry;
  clear(): void;
}

export function createCloudLog(now: () => Date = () => new Date()): CloudLog {
  const entries: CloudLogEntry[] = [];
  let nextId = 1;
  return {
    list: () => entries,
    clear() {
      entries.length = 0;
    },
    record(input: CloudLogInput): CloudLogEntry {
      const entry: CloudLogEntry = {
        id: String(nextId),
        at: input.at ?? now().toISOString(),
        purpose: input.purpose,
        inferenceSource: input.inferenceSource,
        sentToCloud: input.sentToCloud,
        delivery: input.delivery,
        report: input.report,
        payloadText: input.payloadText,
        note: input.note,
        imagePreviewUrl: input.imagePreviewUrl ?? null,
      };
      nextId += 1;
      entries.push(entry);
      return entry;
    },
  };
}

export function cloudLogSummary(entries: readonly CloudLogEntry[]): string {
  if (entries.length === 0) {
    return 'No payloads recorded.';
  }
  const sent = entries.filter((entry) => entry.sentToCloud).length;
  const unknown = entries.filter((entry) => entry.delivery === 'unknown').length;
  if (unknown > 0) {
    return `${entries.length} payloads recorded. ${sent} confirmed sent to the cloud. Delivery could not be confirmed for ${unknown}.`;
  }
  const noun = entries.length === 1 ? 'payload' : 'payloads';
  const label = entries.some((entry) => entry.purpose === 'scan') ? noun : `redacted ${noun}`;
  if (sent === 0) {
    return `${entries.length} ${label} recorded. None were sent to the cloud.`;
  }
  const sentNoun = sent === 1 ? 'was' : 'were';
  return `${entries.length} ${label} recorded. ${sent} ${sentNoun} sent to the cloud.`;
}
