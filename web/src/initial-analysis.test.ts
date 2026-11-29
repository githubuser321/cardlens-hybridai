// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { SESSION_CONSENT_KEY } from './compliance/storage-inventory';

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
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});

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
  vi.resetModules();
  const html = readFileSync('index.html', 'utf8');
  document.body.innerHTML = html.match(/<body>([\s\S]*)<\/body>/)?.[1] ?? '';
  window.history.replaceState(null, '', '/');
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  for (const key of ['API_KEY', 'AUTH_DOMAIN', 'PROJECT_ID', 'STORAGE_BUCKET', 'MESSAGING_SENDER_ID', 'APP_ID']) {
    vi.stubEnv(`VITE_FIREBASE_${key}`, 'fictional-test-config');
  }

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
    expect(prompt).toHaveBeenCalled();
  } else {
    expect(create).not.toHaveBeenCalled();
  }
  expect(request).not.toHaveBeenCalled();
  expect(document.querySelector('dialog[open]')).toBeNull();
  expect(document.getElementById('analysis-status')?.textContent).toContain('Nothing was sent.');
});
