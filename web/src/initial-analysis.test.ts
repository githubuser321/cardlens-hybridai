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
    expect(prompt).toHaveBeenCalledTimes(3);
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
