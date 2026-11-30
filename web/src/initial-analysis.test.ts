// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { FIRST_RUN_STORAGE_KEY, SESSION_CONSENT_KEY } from './compliance/storage-inventory';
import { SAMPLE_STATEMENT_LINES } from './parse/sample-statement';

vi.mock('firebase/ai', async () => {
  // Use the Prompt API adapter from the browser build. Vitest otherwise loads the Node entry.
  const require = createRequire(import.meta.url);
  const root = dirname(require.resolve('@firebase/ai/package.json'));
  const browserEntry = pathToFileURL(join(root, 'dist/esm/index.esm.js')).href;
  const sdk = await import(/* @vite-ignore */ browserEntry) as typeof import('firebase/ai');
  return { ...sdk, getGenerativeModel: vi.fn(sdk.getGenerativeModel) };
});

vi.mock('./flags/load-flags', () => ({
  readRemoteFlagValues: async () => null,
}));

vi.mock('./pdf/extract-text', () => ({
  extractPdfLines: vi.fn(),
}));

vi.mock('./pdf/render-page', () => ({
  renderPdfPageImage: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});

function mountApp(): void {
  vi.resetModules();
  const html = readFileSync('index.html', 'utf8');
  document.body.innerHTML = html.match(/<body>([\s\S]*)<\/body>/)?.[1] ?? '';
  window.history.replaceState(null, '', '/');
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  for (const key of ['API_KEY', 'AUTH_DOMAIN', 'PROJECT_ID', 'STORAGE_BUCKET', 'MESSAGING_SENDER_ID', 'APP_ID']) {
    vi.stubEnv(`VITE_FIREBASE_${key}`, 'fictional-test-config');
  }

}

it.each([
  { availability: 'available', fails: false, usesModel: true },
  { availability: 'unavailable', fails: false, usesModel: false },
  { availability: 'downloading', fails: false, usesModel: false },
  { availability: 'downloadable', fails: false, usesModel: false },
  { availability: 'unsupported', fails: false, usesModel: false },
  { availability: 'available', fails: true, usesModel: true },
])('keeps initial analysis local with $availability (failure: $fails)', async ({
  availability,
  fails,
  usesModel,
}) => {
  mountApp();

  // Even a previously granted text permission must not select hybrid inference.
  sessionStorage.setItem(SESSION_CONSENT_KEY, JSON.stringify({ text: 'granted' }));
  const request = vi.fn().mockRejectedValue(new Error('Unexpected network request'));
  vi.stubGlobal('fetch', request);
  const prompt = vi.fn().mockImplementation((_input: unknown, options: { responseConstraint: { properties: object } }) => {
    if (fails) {
      throw new Error('Local model failed');
    }
    if ('categorizations' in options.responseConstraint.properties) {
      const items = Array.from({ length: 20 }, () => ({ merchant: 'Sample', category: 'groceries' }));
      return JSON.stringify({ categorizations: items });
    }
    return JSON.stringify({ summary: 'Test model summary', insights: ['Test insight'] });
  });
  const create = vi.fn().mockResolvedValue({ prompt, destroy: vi.fn() });
  const languageModel = availability === 'unsupported' ? undefined : {
    availability: vi.fn().mockResolvedValue(availability),
    create,
  };
  vi.stubGlobal('LanguageModel', languageModel);

  await import('./main');
  document.getElementById('load-sample')?.click();
  expect(document.getElementById('analysis-progress')?.textContent).toContain('Parsing statement');
  document.getElementById('load-sample')?.click();
  await vi.waitFor(() => expect(window.location.hash).toBe('#results'));

  const { getGenerativeModel, InferenceMode } = await import('firebase/ai');
  const modelCalls = vi.mocked(getGenerativeModel).mock.calls;
  expect(modelCalls.length > 0).toBe(usesModel);
  for (const [, params] of modelCalls) {
    expect(params).toMatchObject({ mode: InferenceMode.ONLY_ON_DEVICE });
  }
  const badge = document.getElementById('result-chip-row')?.textContent;
  expect(badge).toContain(usesModel && !fails ? 'AI on your phone' : 'Basic sorting (no AI)');
  expect(document.body.textContent?.includes('Test model summary')).toBe(usesModel && !fails);
  if (usesModel) {
    expect(prompt).toHaveBeenCalledTimes(fails ? 1 : 3);
  } else {
    expect(create).not.toHaveBeenCalled();
  }
  expect(request).not.toHaveBeenCalled();
  expect(document.querySelector('dialog[open]')).toBeNull();
  expect(document.getElementById('analysis-status')?.textContent).toContain('Nothing was sent.');
});

it.each(['blocked', 'declined', 'failed', 'insights-declined', 'timeout'] as const)(
  'preserves the successful dashboard when cloud improvement is %s',
  async (mode) => {
    mountApp();
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(
      mode === 'blocked' ? ['en-US', 'en-GB'] : ['en-US'],
    );
    const prompt = vi.fn().mockImplementation((_input: unknown, options: { responseConstraint: { properties: object } }) => {
      if ('categorizations' in options.responseConstraint.properties) {
        return JSON.stringify({ categorizations: Array.from({ length: 20 }, () => ({ merchant: 'Sample', category: 'groceries' })) });
      }
      return JSON.stringify({ summary: 'Previously successful local summary', insights: ['Local insight'] });
    });
    vi.stubGlobal('LanguageModel', {
      availability: vi.fn().mockResolvedValue('available'),
      create: vi.fn().mockResolvedValue({ prompt, destroy: vi.fn() }),
    });
    const hybrid = await import('./analyze/firebase-model');
    const generateContent = vi.fn().mockResolvedValue({
      text: JSON.stringify({ categorizations: Array.from({ length: 20 }, () => ({ merchant: 'Sample', category: 'other' })) }),
      inferenceSource: 'in_cloud',
    });
    if (mode === 'timeout') generateContent.mockImplementation(() => new Promise(() => {}));
    const openHybrid = vi.spyOn(hybrid, 'firebaseHybridMerchantModel');
    if (mode === 'failed') {
      openHybrid.mockRejectedValue(new Error('Fictional service diagnostic'));
    } else {
      openHybrid.mockResolvedValue({ generateContent });
    }
    const insights = await import('./analyze/firebase-insights');
    const openInsights = vi.spyOn(insights, 'firebaseHybridInsightsModel');

    await import('./main');
    document.getElementById('load-sample')?.click();
    await vi.waitFor(() => expect(window.location.hash).toBe('#results'));
    const result = () => ['analysis-status', 'result-chip-row', 'transaction-rows', 'insights-summary']
      .map((id) => document.getElementById(id)?.textContent);
    const original = result();
    expect(original).toContain('Previously successful local summary');

    document.getElementById('improve-cloud')?.click();
    if (mode !== 'blocked') {
      await vi.waitFor(() => expect(document.getElementById('consent-purpose')?.textContent).toBe('Categorization'));
      if (mode === 'declined') {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      } else {
        const accept = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
          .find((button) => button.textContent === 'Send redacted text');
        expect(accept).toBeDefined();
        document.getElementById('improve-cloud')?.click();
        if (mode === 'timeout') vi.useFakeTimers();
        accept?.click();
        if (mode === 'timeout') await vi.advanceTimersByTimeAsync(30_000);
      }
    }
    if (mode === 'insights-declined') {
      await vi.waitFor(() => expect(document.getElementById('consent-purpose')?.textContent).toBe('Spending insights'));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
    await vi.waitFor(() => expect(document.getElementById('cloud-send-detail')?.textContent).toMatch(/results are still here/));
    expect(result()).toEqual(original);
    expect(openHybrid).toHaveBeenCalledTimes(mode === 'blocked' || mode === 'declined' ? 0 : 1);
    expect(openInsights).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('Fictional service diagnostic');
  },
);

it.each(['load-demo', 'empty-demo'])('shows demo progress beside %s and restores it on failure', async (id) => {
  mountApp();
  let resolveDownload!: (response: Response) => void;
  const fetchDemo = vi.fn(() => new Promise<Response>((resolve) => { resolveDownload = resolve; }));
  vi.stubGlobal('fetch', fetchDemo);
  await import('./main');
  const button = document.querySelector<HTMLButtonElement>(`#${id}`)!;
  const stage = document.getElementById(`${id}-stage`);
  const alternate = document.querySelector<HTMLButtonElement>(id === 'load-demo' ? '#empty-demo' : '#load-demo');
  button.click();
  expect(button.textContent).toBe('Review terms…');
  expect(button.disabled).toBe(true);
  expect(stage?.hidden).toBe(false);
  expect(stage?.textContent).toBe('Waiting for terms acceptance.');
  expect(fetchDemo).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(document.getElementById('demo-terms-check')).not.toBeNull());
  document.querySelector<HTMLInputElement>('#demo-terms-check')?.click();
  document.getElementById('demo-terms-agree')?.click();
  await vi.waitFor(() => expect(button.textContent).toBe('Loading demo…'));
  expect(stage?.textContent).toBe('Loading the fictional demo statement.');
  expect(alternate?.disabled).toBe(true);
  alternate?.click();
  button.click();
  expect(fetchDemo).toHaveBeenCalledTimes(1);

  resolveDownload(new Response(null, { status: 503 }));
  await vi.waitFor(() => expect(stage?.textContent).toMatch(/could not be analyzed/));
  expect(button.textContent).toBe('Try demo statement');
  expect(button.disabled).toBe(false);
  expect(alternate?.disabled).toBe(false);
});

it('keeps the demo stage beside the initiating button through on-device analysis', async () => {
  mountApp();
  localStorage.setItem(FIRST_RUN_STORAGE_KEY, JSON.stringify({
    continuedAt: '2026-11-19T00:00:00.000Z',
    textVersion: '2026-11-15',
  }));
  const { extractPdfLines } = await import('./pdf/extract-text');
  vi.mocked(extractPdfLines).mockResolvedValue([[...SAMPLE_STATEMENT_LINES]]);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Fictional PDF')));
  const button = document.querySelector<HTMLButtonElement>('#load-demo')!;
  const stage = document.getElementById('load-demo-stage');
  const stages: string[] = [];
  const prompt = vi.fn().mockImplementation((_input: unknown, options: { responseConstraint: { properties: object } }) => {
    expect(button.textContent).toBe('Analyzing demo…');
    expect(button.disabled).toBe(true);
    stages.push(stage?.textContent ?? '');
    if ('categorizations' in options.responseConstraint.properties) {
      return JSON.stringify({ categorizations: Array.from({ length: 20 }, () => ({ merchant: 'Sample', category: 'groceries' })) });
    }
    return JSON.stringify({ summary: 'Fictional demo summary', insights: ['Fictional insight'] });
  });
  vi.stubGlobal('LanguageModel', {
    availability: vi.fn().mockResolvedValue('available'),
    create: vi.fn().mockResolvedValue({ prompt, destroy: vi.fn() }),
  });
  await import('./main');
  button.click();
  expect(button.textContent).toBe('Loading demo…');
  await vi.waitFor(() => expect(window.location.hash).toBe('#results'));
  expect(stages).toContain('Categorizing transactions with on-device AI…');
  expect(stages).toContain('Generating insights with on-device AI…');
  expect(button.disabled).toBe(false);
  expect(stage?.textContent).toBe('');
});

function selectFictionalPdf(file = new File(['Fictional test document'], 'fictional.pdf', { type: 'application/pdf' })): void {
  const input = document.querySelector<HTMLInputElement>('#pdf-file')!;
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [file],
  });
  input.dispatchEvent(new Event('change'));
}

it('finishes a three-page upload with correct local totals when the second inference batch stalls', async () => {
  mountApp();
  sessionStorage.setItem(SESSION_CONSENT_KEY, JSON.stringify({ text: 'granted' }));
  const pages = Array.from({ length: 3 }, (_, page) =>
    Array.from({ length: 10 }, (_, row) => `${page * 10 + row + 1}/11/26 Fictional Grocery ILS 10.20`));
  const { extractPdfLines } = await import('./pdf/extract-text');
  vi.mocked(extractPdfLines).mockResolvedValue(pages);
  const request = vi.fn().mockRejectedValue(new Error('Unexpected network request'));
  vi.stubGlobal('fetch', request);
  let finish!: (text: string) => void;
  const prompt = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({
      categorizations: Array.from({ length: 20 }, () => ({ merchant: 'Fictional Grocery', category: 'other' })),
    }))
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  vi.stubGlobal('LanguageModel', {
    availability: vi.fn().mockResolvedValue('available'),
    create: vi.fn().mockResolvedValue({ prompt, destroy: vi.fn() }),
  });
  await import('./main');
  const uploadStage = document.getElementById('upload-stage');
  const input = document.querySelector<HTMLInputElement>('#pdf-file')!;
  document.getElementById('drop-zone')!.scrollIntoView = vi.fn();
  document.getElementById('hero-upload')?.click();
  vi.useFakeTimers();
  selectFictionalPdf();
  expect(document.getElementById('upload-progress')?.hidden).toBe(false);
  expect(document.getElementById('upload-spinner')?.hidden).toBe(false);
  expect(uploadStage?.textContent).toMatch(/Reading PDF/);
  expect(input.disabled).toBe(true);
  selectFictionalPdf();
  await vi.advanceTimersByTimeAsync(10);
  expect(uploadStage?.textContent).toContain('Categorizing');
  expect(prompt).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(window.location.hash).toBe('#results');
  expect(document.getElementById('metric-total')?.textContent).toMatch(/306\.00/);
  expect(document.getElementById('metric-count')?.textContent).toBe('30');
  expect(document.getElementById('analysis-status')?.textContent).toContain('Local results are shown');
  expect(document.getElementById('result-chip-row')?.textContent).toContain('Basic sorting');
  expect(prompt).toHaveBeenCalledTimes(2);
  expect(extractPdfLines).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
  expect(input.disabled).toBe(false);

  vi.mocked(extractPdfLines).mockResolvedValue([['01/12/26 Fictional Replacement ILS 12.00']]);
  selectFictionalPdf();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.getElementById('metric-total')?.textContent).toMatch(/12\.00/);
  expect(document.getElementById('analysis-status')?.textContent).toContain('A previous model request is still running');
  expect(prompt).toHaveBeenCalledTimes(2);
  finish(JSON.stringify({ categorizations: [{ merchant: 'Fictional Late Result', category: 'other' }] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(document.getElementById('metric-total')?.textContent).toMatch(/12\.00/);
});

it('cancels a stuck PDF reader, ignores its late result, and refuses a PDF with no transactions', async () => {
  mountApp();
  const { extractPdfLines } = await import('./pdf/extract-text');
  let finish!: (pages: string[][]) => void;
  vi.mocked(extractPdfLines).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await import('./main');
  selectFictionalPdf();
  document.getElementById('cancel-upload')?.click();
  await vi.waitFor(() => expect(document.getElementById('upload-stage')?.textContent).toContain('canceled'));
  expect(vi.mocked(extractPdfLines).mock.calls[0]?.[1]?.aborted).toBe(true);
  finish([['01/11/26 Fictional Grocery ILS 10.20']]);
  await Promise.resolve();
  expect(document.getElementById('dashboard')?.hidden).toBe(true);

  vi.mocked(extractPdfLines).mockResolvedValue([['Fictional document without transaction rows']]);
  selectFictionalPdf();
  await vi.waitFor(() => expect(document.getElementById('upload-stage')?.textContent).toContain('Unsupported statement format'));
  expect(document.getElementById('dashboard')?.hidden).toBe(true);
});

it('bounds the whole local inference stage across successive batches', async () => {
  mountApp();
  const rows = Array.from({ length: 100 }, (_, index) =>
    `${(index % 28) + 1}/11/26 Fictional Grocery ILS 1.00`);
  const { extractPdfLines } = await import('./pdf/extract-text');
  vi.mocked(extractPdfLines).mockResolvedValue([rows]);
  const prompt = vi.fn(() => new Promise<string>((resolve) => {
    setTimeout(() => resolve(JSON.stringify({
      categorizations: Array.from({ length: 20 }, () => ({ merchant: 'Fictional Grocery', category: 'other' })),
    })), 17_000);
  }));
  vi.stubGlobal('LanguageModel', {
    availability: vi.fn().mockResolvedValue('available'),
    create: vi.fn().mockResolvedValue({ prompt, destroy: vi.fn() }),
  });
  await import('./main');
  vi.useFakeTimers();
  selectFictionalPdf();
  await vi.advanceTimersByTimeAsync(60_100);
  expect(window.location.hash).toBe('#results');
  expect(prompt).toHaveBeenCalledTimes(4);
  expect(document.getElementById('metric-count')?.textContent).toBe('100');
  expect(document.getElementById('analysis-status')?.textContent).toContain('Local results are shown');
});

it('bounds the PDF reader and leaves no totals when extraction takes too long', async () => {
  mountApp();
  const { extractPdfLines } = await import('./pdf/extract-text');
  vi.mocked(extractPdfLines).mockImplementation(() => new Promise(() => {}));
  await import('./main');
  vi.useFakeTimers();
  selectFictionalPdf();
  await vi.advanceTimersByTimeAsync(45_000);
  expect(document.getElementById('upload-stage')?.textContent).toContain('Reading this PDF took too long');
  expect(document.getElementById('upload-spinner')?.hidden).toBe(true);
  expect(document.getElementById('dashboard')?.hidden).toBe(true);
  expect(vi.mocked(extractPdfLines).mock.calls[0]?.[1]?.aborted).toBe(true);
});

it.each(['Hebrew merchants', 'oversized prompts'])('uses local sorting for %s without attempting inference', async (kind) => {
  mountApp();
  const merchant = kind === 'Hebrew merchants' ? '\u05D7\u05E0\u05D5\u05EA \u05D1\u05D3\u05D9\u05E7\u05D4' : 'Fictional Merchant '.repeat(20);
  const months = [[1, 23], [2, 23], [3, 22]];
  const pages = months.map(([page, count]) => Array.from({ length: count ?? 0 }, (_, index) =>
    `${index + 1}/${page === 1 ? '09' : '10'}/26 ${merchant} ILS 10.00`));
  const { extractPdfLines } = await import('./pdf/extract-text');
  vi.mocked(extractPdfLines).mockResolvedValue(pages);
  const create = vi.fn();
  const request = vi.fn().mockRejectedValue(new Error('Unexpected network request'));
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('LanguageModel', { availability: vi.fn().mockResolvedValue('available'), create });
  sessionStorage.setItem(SESSION_CONSENT_KEY, JSON.stringify({ text: 'granted' }));

  await import('./main');
  selectFictionalPdf();
  await vi.waitFor(() => expect(window.location.hash).toBe('#results'));
  expect(document.getElementById('metric-count')?.textContent).toBe('68');
  expect(document.getElementById('metric-total')?.textContent).toMatch(/680\.00/);
  expect(document.getElementById('summary-month')?.textContent).toBe(' on this statement (2 months)');
  expect(document.getElementById('analysis-status')?.textContent).toMatch(/configured for English|prompt budget/);
  expect(document.getElementById('result-chip-row')?.textContent).toContain('Basic sorting');
  expect(create).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('cannot publish local fallback results after cancellation during insights', async () => {
  mountApp();
  const { extractPdfLines } = await import('./pdf/extract-text');
  vi.mocked(extractPdfLines).mockResolvedValue([['01/10/26 Fictional Bookshop ILS 10.00']]);
  let finish!: (text: string) => void;
  const prompt = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ categorizations: [{ merchant: 'Fictional Bookshop', category: 'shopping' }] }))
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  vi.stubGlobal('LanguageModel', {
    availability: vi.fn().mockResolvedValue('available'),
    create: vi.fn().mockResolvedValue({ prompt, destroy: vi.fn() }),
  });
  await import('./main');
  selectFictionalPdf();
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
  document.getElementById('cancel-upload')?.click();
  await vi.waitFor(() => expect(document.getElementById('upload-stage')?.textContent).toContain('canceled'));
  expect(document.getElementById('dashboard')?.hidden).toBe(true);
  expect(window.location.hash).not.toBe('#results');

  vi.mocked(extractPdfLines).mockResolvedValue([['02/10/26 Fictional Replacement ILS 40.00']]);
  selectFictionalPdf();
  await vi.waitFor(() => expect(document.getElementById('metric-total')?.textContent).toMatch(/40\.00/));
  expect(prompt).toHaveBeenCalledTimes(2);
  finish(JSON.stringify({ summary: 'Late fictional result', insights: ['Late fictional insight'] }));
  await Promise.resolve();
  expect(document.getElementById('metric-total')?.textContent).toMatch(/40\.00/);
  expect(document.getElementById('insights-summary')?.textContent).not.toContain('Late');

});

it.each(['canceled', 'invalid', 'unsupported', 'failed'] as const)(
  'keeps the last successful dashboard and statement text when a replacement is %s',
  async (mode) => {
    mountApp();
    const { extractPdfLines } = await import('./pdf/extract-text');
    vi.mocked(extractPdfLines).mockResolvedValueOnce([['01/10/26 Fictional Original ILS 15.30']]);
    await import('./main');
    selectFictionalPdf();
    await vi.waitFor(() => expect(document.getElementById('metric-total')?.textContent).toMatch(/15\.30/));
    const prior = () => ['metric-total', 'transaction-rows', 'insights-summary', 'pdf-lines']
      .map((id) => document.getElementById(id)?.textContent);
    const original = prior();
    let finish: ((pages: string[][]) => void) | undefined;

    if (mode === 'canceled') {
      vi.mocked(extractPdfLines).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      selectFictionalPdf();
      document.getElementById('cancel-upload')?.click();
    } else if (mode === 'invalid') {
      selectFictionalPdf(new File(['Fictional unsupported file'], 'fictional.txt', { type: 'text/plain' }));
    } else {
      if (mode === 'failed') vi.mocked(extractPdfLines).mockRejectedValueOnce(new Error('Fictional PDF error'));
      else vi.mocked(extractPdfLines).mockResolvedValueOnce([['Fictional file with no transaction rows']]);
      selectFictionalPdf();
    }
    const expectedStatus = {
      canceled: /processing canceled/,
      invalid: /Choose a PDF/,
      unsupported: /Unsupported statement format/,
      failed: /Could not read this PDF/,
    }[mode];
    await vi.waitFor(() => expect(document.getElementById('upload-stage')?.textContent).toMatch(expectedStatus));
    await vi.waitFor(() => expect(document.getElementById('upload-spinner')?.hidden).toBe(true));
    finish?.([['03/10/26 Fictional Canceled ILS 99.00']]);
    await Promise.resolve();
    expect(document.getElementById('dashboard')?.hidden).toBe(false);
    expect(prior()).toEqual(original);
  },
);

it('finishes the English demo when each on-device call takes twelve seconds', async () => {
  mountApp();
  localStorage.setItem(FIRST_RUN_STORAGE_KEY, JSON.stringify({
    continuedAt: '2026-11-19T00:00:00.000Z', textVersion: '2026-11-15',
  }));
  const { extractPdfLines } = await import('./pdf/extract-text');
  vi.mocked(extractPdfLines).mockResolvedValue([['01/10/26 Fictional Cafe USD 10.00']]);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Fictional PDF')));
  const prompt = vi.fn().mockImplementation((_input: unknown, options: { responseConstraint: { properties: object } }) =>
    new Promise<string>((resolve) => setTimeout(() => resolve(JSON.stringify(
      'categorizations' in options.responseConstraint.properties
        ? { categorizations: [{ merchant: 'Fictional Cafe', category: 'dining' }] }
        : { summary: 'Fictional local demo insight', insights: ['Fictional detail'] },
    )), 12_000)));
  vi.stubGlobal('LanguageModel', {
    availability: vi.fn().mockResolvedValue('available'),
    create: vi.fn().mockResolvedValue({ prompt, destroy: vi.fn() }),
  });
  await import('./main');
  vi.useFakeTimers();
  document.getElementById('load-demo')?.click();
  await vi.advanceTimersByTimeAsync(25_000);
  expect(prompt).toHaveBeenCalledTimes(2);
  expect(window.location.hash).toBe('#results');
  expect(document.getElementById('insights-summary')?.textContent).toBe('Fictional local demo insight');
  expect(document.getElementById('result-chip-row')?.textContent).toMatch(/AI on/);
});
