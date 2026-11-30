// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_SEND_ERROR_BODY,
  CLOUD_SEND_ERROR_MESSAGE,
  CLOUD_SEND_ERROR_TITLE,
  CLOUD_SEND_IDLE_LABEL,
  CLOUD_SEND_PENDING_DETAIL,
  CLOUD_SEND_PENDING_LABEL,
  CLOUD_SEND_SUCCESS_TITLE,
  applyCloudSendPhase,
  cloudBannerOutcome,
  cloudSendElements,
  createCloudSendSession,
  devCloudFailureRequested,
} from './cloud-send';

function mountApp(): void {
  const html = readFileSync(path.resolve('index.html'), 'utf8');
  document.body.innerHTML = html.match(/<body>([\s\S]*)<\/body>/)?.[1]?.replace(/<script[\s\S]*?<\/script>/g, '') ?? '';
}

function elements() {
  const els = cloudSendElements(document);
  if (!els) {
    throw new Error('cloud send markup missing');
  }
  return els;
}

describe('cloud send state', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows a busy pending state and keeps the local-results note', () => {
    mountApp();
    const els = elements();
    applyCloudSendPhase(els, 'pending');
    expect(els.button.disabled).toBe(true);
    expect(els.button.getAttribute('aria-busy')).toBe('true');
    expect(els.button.getAttribute('aria-disabled')).toBe('true');
    expect(els.label.textContent).toBe(CLOUD_SEND_PENDING_LABEL);
    expect(els.spinner.hidden).toBe(false);
    expect(els.banner.hidden).toBe(false);
    expect(els.banner.getAttribute('role')).toBe('status');
    expect(els.banner.getAttribute('aria-live')).toBe('polite');
    expect(els.title.textContent).toBe(CLOUD_SEND_PENDING_LABEL);
    expect(els.detail.textContent).toBe(CLOUD_SEND_PENDING_DETAIL);
    expect(els.retry.hidden).toBe(true);
  });

  it('confirms success and restores the button', () => {
    mountApp();
    const els = elements();
    const session = createCloudSendSession(els, {
      setTimer: () => 1,
      clearTimer: () => undefined,
    });
    const ticket = session.startPending();
    session.succeed(ticket);
    expect(session.phase()).toBe('success');
    expect(els.title.textContent).toBe(CLOUD_SEND_SUCCESS_TITLE);
    expect(els.button.disabled).toBe(false);
    expect(els.label.textContent).toBe(CLOUD_SEND_IDLE_LABEL);
    expect(els.spinner.hidden).toBe(true);
    expect(els.dismiss.hidden).toBe(false);
    session.dismiss();
    expect(session.phase()).toBe('idle');
    expect(els.banner.hidden).toBe(true);
  });

  it('shows an error with Retry and restores the button', () => {
    mountApp();
    const els = elements();
    const session = createCloudSendSession(els, {
      setTimer: () => 1,
      clearTimer: () => undefined,
    });
    const ticket = session.startPending();
    session.fail(ticket, CLOUD_SEND_ERROR_MESSAGE);
    expect(session.phase()).toBe('error');
    expect(els.title.textContent).toBe(CLOUD_SEND_ERROR_TITLE);
    expect(els.detail.textContent).toBe(CLOUD_SEND_ERROR_BODY);
    expect(els.technical?.hidden).toBe(true);
    expect(els.retry.hidden).toBe(false);
    expect(els.retry.textContent).toBe('Retry');
    expect(els.button.disabled).toBe(false);
    expect(els.button.getAttribute('aria-busy')).toBe('false');
    expect(els.label.textContent).toBe(CLOUD_SEND_IDLE_LABEL);
  });

  it('keeps Retry visible, disabled, and next to its stage while retrying', () => {
    mountApp();
    const els = elements();
    const session = createCloudSendSession(els);
    expect(els.button.nextElementSibling).toBe(els.banner);
    const ticket = session.startPending('retry');
    expect(els.retry.hidden).toBe(false);
    expect(els.retry.disabled).toBe(true);
    expect(els.retry.textContent).toBe('Retrying…');
    expect(els.retry.getAttribute('aria-busy')).toBe('true');
    expect(els.button.disabled).toBe(true);
    expect(els.label.textContent).toBe(CLOUD_SEND_IDLE_LABEL);
    expect(els.title.textContent).toBe('Preparing prompts…');
    session.waiting(ticket, 'categorization');
    expect(els.retry.textContent).toBe('Waiting for approval…');
    expect(els.title.textContent).toBe('Waiting for categorization approval…');
    session.processing(ticket, 'categorization');
    expect(els.title.textContent).toBe('Processing categorization…');
    session.fail(ticket);
    expect(els.retry.disabled).toBe(false);
    expect(els.retry.textContent).toBe('Retry');
    expect(els.retry.getAttribute('aria-busy')).toBe('false');
  });

  it('separates approval and processing, and keeps a timeout terminal', () => {
    vi.useFakeTimers();
    mountApp();
    const els = elements();
    const session = createCloudSendSession(els);
    const ticket = session.startPending();
    expect(els.label.textContent).toBe('Preparing prompts…');
    expect(els.spinner.hidden).toBe(false);
    expect(els.title.textContent).toBe('Preparing prompts…');
    session.waiting(ticket, 'categorization');
    vi.advanceTimersByTime(120_000);
    expect(session.phase()).toBe('approval');
    expect(els.title.textContent).toContain('Waiting for categorization approval');
    expect(els.spinner.hidden).toBe(true);
    session.processing(ticket, 'categorization');
    expect(els.title.textContent).toContain('Processing categorization');
    expect(els.spinner.hidden).toBe(false);
    session.waiting(ticket, 'spending insights');
    expect(els.title.textContent).toContain('Waiting for spending insights approval');
    session.processing(ticket, 'spending insights');
    session.fail(ticket, 'Cloud AI timed out. Delivery could not be confirmed.');
    session.succeed(ticket);
    expect(session.phase()).toBe('error');
    expect(els.detail.textContent).toContain('Delivery could not be confirmed');
    expect(els.detail.textContent).toContain('Your previous results are still here.');
  });

  it('treats a finished on-device call as success and a real failure as an error', () => {
    expect(cloudBannerOutcome({
      modelInvoked: true,
      callOutcomes: ['ok'],
      callDetail: null,
      sentToCloud: false,
      sources: ['ON_DEVICE'],
      insightsOutcome: 'ok',
    })).toEqual({ ok: true, message: null });
    const appCheck = 'App Check did not return a usable token, so the cloud model was not called. (app-check/recaptcha-error)';
    expect(cloudBannerOutcome({
      modelInvoked: true,
      callOutcomes: ['failed'],
      callDetail: appCheck,
      sentToCloud: false,
      sources: ['RULES'],
      insightsOutcome: 'failed',
    })).toEqual({ ok: false, message: appCheck });
    expect(cloudBannerOutcome({
      modelInvoked: false,
      callOutcomes: [],
      callDetail: null,
      sentToCloud: false,
      sources: ['RULES'],
      insightsOutcome: 'skipped',
    })).toEqual({ ok: false, message: 'Cloud AI did not start.' });
    mountApp();
    const els = elements();
    const status = document.getElementById('analysis-status');
    if (status) {
      status.textContent = 'Parsing demo-statement.pdf…';
      status.hidden = false;
    }
    applyCloudSendPhase(els, 'pending');
    expect(status?.hidden).toBe(true);
    applyCloudSendPhase(els, 'error', appCheck);
    expect(els.title.textContent).toBe(CLOUD_SEND_ERROR_TITLE);
    expect(els.detail.textContent).toContain('App Check did not return a usable token');
    expect(els.detail.textContent).not.toContain('app-check/recaptcha-error');
    expect(els.technical?.hidden).toBe(false);
    expect(els.technical?.open).toBe(false);
    expect(els.technicalBody?.textContent).toContain('app-check/recaptcha-error');
    expect(status?.hidden).toBe(true);
  });

  it('honors the dev failure flag only while this build is a dev build', () => {
    window.history.pushState(null, '', '/#results');
    expect(devCloudFailureRequested()).toBe(false);
    window.history.pushState(null, '', '/?fail-cloud=1#results');
    expect(devCloudFailureRequested()).toBe(import.meta.env.DEV === true);
  });
});
