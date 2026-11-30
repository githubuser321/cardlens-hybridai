import { expect, it, vi } from 'vitest';
import { analyzeTransactions, prepareCategorization } from './categorize';
import { createApprovedModel } from './approved-model';
import { createInsights } from '../insights/create-insights';
import { createCloudLog, cloudLogSummary } from '../cloud-log';
import { parseStatementLines } from '../parse/statement';
import { SAMPLE_STATEMENT_LINES } from '../parse/sample-statement';

const lines = SAMPLE_STATEMENT_LINES;
const parsed = parseStatementLines(lines);

it('previews all batches and sends the exact prompts, with separate approval for final insights', async () => {
  const prepared = prepareCategorization(parsed, lines, 2);
  const batch = prepared.batches.map(({ prompt }) => prompt);
  expect(batch.length).toBeGreaterThan(1);
  const ask = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const generateContent = vi.fn().mockResolvedValue({
    text: 'malformed response',
    inferenceSource: 'in_cloud',
  });
  const openHybrid = vi.fn().mockResolvedValue({ generateContent });
  const options = { ask, openHybrid, blockReason: () => null };
  const result = await analyzeTransactions(parsed, {
    lines, prepared, model: createApprovedModel({ ...options, batch }),
  });
  expect(ask).toHaveBeenCalledExactlyOnceWith(batch.join('\n\n────────\n\n'));
  expect(generateContent.mock.calls.map(([prompt]) => prompt)).toEqual(batch);
  expect(result.calls.every((call) => call.delivery === 'sent' && call.outcome === 'failed')).toBe(true);
  expect(result.transactions.every((transaction) => transaction.inferenceSource === 'RULES')).toBe(true);
  const insights = await createInsights({ ...result, lines, model: createApprovedModel(options) });
  expect(ask).toHaveBeenCalledTimes(2);
  expect(ask).toHaveBeenLastCalledWith(insights.prompt);
  expect(insights.prompt).toContain(insights.payloadText);
  expect(insights.delivery).toBe('declined');
  expect(generateContent).toHaveBeenCalledTimes(batch.length);
});

it('never opens a model for declined or unpreviewed prompts', async () => {
  const ask = vi.fn().mockResolvedValue(false);
  const openHybrid = vi.fn();
  const model = createApprovedModel({ batch: ['Approved candidate'], ask, openHybrid, blockReason: () => null });
  await expect(model.generateContent('Different prompt')).rejects.toMatchObject({ delivery: 'failed-before-send' });
  expect(ask).not.toHaveBeenCalled();
  await expect(model.generateContent('Approved candidate')).rejects.toThrow(/not sent/);
  expect(openHybrid).not.toHaveBeenCalled();
});

it.each(['failed-before-send', 'unknown'] as const)('records %s without retaining raw error text', async (delivery) => {
  const raw = new Error('Fictional fragment echoed by service');
  const openHybrid = delivery === 'failed-before-send' ? vi.fn().mockRejectedValue(raw)
    : vi.fn().mockResolvedValue({ generateContent: vi.fn().mockRejectedValue(raw) });
  const model = createApprovedModel({ ask: async () => true, openHybrid, blockReason: () => null });
  const analysis = await analyzeTransactions(parsed, { lines });
  const insights = await createInsights({ ...analysis, lines, model });
  expect(insights.delivery).toBe(delivery);
  expect(insights.detail).not.toContain(raw.message);
  const log = createCloudLog();
  log.record({ purpose: 'insights', delivery, sentToCloud: false, inferenceSource: 'RULES',
    payloadText: insights.prompt, report: insights.report, note: insights.note });
  if (delivery === 'unknown') {
    expect(cloudLogSummary(log.list())).toContain('Delivery could not be confirmed');
    expect(cloudLogSummary(log.list())).not.toContain('None were sent');
  }
});

it('keeps a confirmed insights send when its response is unusable', async () => {
  const generateContent = vi.fn().mockResolvedValue({ text: '', inferenceSource: 'in_cloud' });
  const model = createApprovedModel({
    ask: async () => true,
    openHybrid: async () => ({ generateContent }),
    blockReason: () => null,
  });
  const analysis = await analyzeTransactions(parsed, { lines });
  const insights = await createInsights({ ...analysis, lines, model });
  expect(generateContent).toHaveBeenCalledExactlyOnceWith(insights.prompt, expect.any(AbortSignal));
  expect(insights).toMatchObject({ delivery: 'sent', sentToCloud: true, outcome: 'failed', inferenceSource: 'RULES' });
});

it('rechecks the gate after opening the hybrid model', async () => {
  let blocked = false;
  const generateContent = vi.fn();
  const model = createApprovedModel({
    ask: async () => true,
    openHybrid: async () => { blocked = true; return { generateContent }; },
    blockReason: () => blocked ? 'Cloud blocked' : null,
  });
  await expect(model.generateContent('Fictional prompt')).rejects.toThrow('Cloud blocked');
  expect(generateContent).not.toHaveBeenCalled();
});

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

it('excludes consent time, aborts on timeout and blocks the remaining batch', async () => {
  vi.useFakeTimers();
  try {
    const approval = deferred<boolean>();
    const generateContent = vi.fn<(prompt: string, signal?: AbortSignal) => Promise<never>>(() => new Promise<never>(() => {}));
    const openHybrid = vi.fn().mockResolvedValue({ generateContent });
    const model = createApprovedModel({
      batch: ['First', 'Second'], ask: () => approval.promise, openHybrid,
      blockReason: () => null, timeoutMs: 30,
    });
    const result = model.generateContent('First');
    const failed = expect(result).rejects.toMatchObject({ delivery: 'unknown' });
    await vi.advanceTimersByTimeAsync(100);
    expect(openHybrid).not.toHaveBeenCalled();
    approval.resolve(true);
    await vi.advanceTimersByTimeAsync(30);
    await failed;
    const signal = generateContent.mock.lastCall?.[1] as AbortSignal | undefined;
    expect(signal?.aborted).toBe(true);
    await expect(model.generateContent('Second')).rejects.toThrow(/blocked/);
    expect(generateContent).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('reports a timeout before submission while waiting for App Check', async () => {
  vi.useFakeTimers();
  try {
    const generateContent = vi.fn(async () => ({ text: 'Fictional result' }));
    const modelReady = deferred<{ generateContent: typeof generateContent }>();
    const model = createApprovedModel({
      ask: async () => true, openHybrid: () => modelReady.promise,
      blockReason: () => null, timeoutMs: 30,
    });
    const failed = expect(model.generateContent('Fictional')).rejects.toMatchObject({ delivery: 'failed-before-send' });
    await vi.advanceTimersByTimeAsync(30);
    await failed;
    modelReady.resolve({ generateContent });
    await vi.advanceTimersByTimeAsync(0);
    expect(generateContent).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps allowlisted service codes and discards echoed diagnostics', async () => {
  const generateContent = vi.fn().mockRejectedValue(
    Object.assign(new Error('Fictional sensitive text'), { code: 'AI/fetch-error' }),
  );
  const model = createApprovedModel({
    ask: async () => true, openHybrid: async () => ({ generateContent }), blockReason: () => null,
  });
  const analysis = await analyzeTransactions(parsed, { lines });
  const result = await createInsights({ ...analysis, lines, model });
  expect(result.detail).toContain('AI/fetch-error');
  expect(result.detail).not.toContain('Fictional sensitive text');
});
