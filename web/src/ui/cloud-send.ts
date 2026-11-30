export const CLOUD_SEND_IDLE_LABEL = 'Improve with Cloud AI';
export const CLOUD_SEND_PENDING_LABEL = 'Sending to Cloud AI…';
export const CLOUD_SEND_PENDING_DETAIL = 'You can keep reading your previous results below.';
export const CLOUD_SEND_SUCCESS_TITLE = 'Analysis results ready';
export const CLOUD_SEND_SUCCESS_DETAIL = 'See the source badges and delivery log for how each result was produced.';
export const CLOUD_SEND_ERROR_MESSAGE = 'Cloud AI did not finish.';
export const CLOUD_SEND_ERROR_TITLE = 'Cloud analysis didn\'t work this time';
export const CLOUD_SEND_ERROR_BODY = 'Your previous results are still here. You can try again.';

export type CloudSendPhase = 'idle' | 'preparing' | 'approval' | 'pending' | 'success' | 'error';

export interface CloudSendElements {
  button: HTMLButtonElement;
  label: HTMLElement;
  spinner: HTMLElement;
  banner: HTMLElement;
  title: HTMLElement;
  detail: HTMLElement;
  retry: HTMLButtonElement;
  dismiss: HTMLButtonElement;
  technical: HTMLDetailsElement | null;
  technicalBody: HTMLElement | null;
}

export interface CloudSendSession {
  startPending(trigger?: 'improve' | 'retry'): number;
  waiting(ticket: number, stage: string): void;
  processing(ticket: number, stage: string): void;
  succeed(ticket: number): void;
  fail(ticket: number, message?: string): void;
  dismiss(): void;
  reset(): void;
  phase(): CloudSendPhase;
}

/** Dev-only. Production builds drop this because DEV is false. */
export interface CloudBannerInput {
  modelInvoked: boolean;
  callOutcomes: readonly string[];
  callDetail: string | null;
  sentToCloud: boolean;
  sources: readonly string[];
  insightsOutcome: string;
}

/** Banner follows the finished call. A completed on-device result is not a failure. */
export function cloudBannerOutcome(input: CloudBannerInput): { ok: boolean; message: string | null } {
  const failed = input.callOutcomes.includes('failed')
    || input.callOutcomes.includes('blocked')
    || input.callOutcomes.includes('declined')
    || input.insightsOutcome === 'failed'
    || input.insightsOutcome === 'blocked'
    || input.insightsOutcome === 'declined';
  const finished = input.callOutcomes.includes('ok')
    || input.insightsOutcome === 'ok'
    || input.sentToCloud
    || input.sources.includes('IN_CLOUD')
    || input.sources.includes('ON_DEVICE');
  if (!failed && finished) {
    return { ok: true, message: null };
  }
  if (failed) {
    return { ok: false, message: input.callDetail || CLOUD_SEND_ERROR_MESSAGE };
  }
  if (!input.modelInvoked) {
    return { ok: false, message: 'Cloud AI did not start.' };
  }
  return { ok: false, message: CLOUD_SEND_ERROR_MESSAGE };
}

export function devCloudFailureRequested(): boolean {
  if (!import.meta.env.DEV) {
    return false;
  }
  return /fail-cloud/.test(`${window.location.search}${window.location.hash}`);
}

export function cloudSendElements(root: ParentNode): CloudSendElements | null {
  const button = root.querySelector('#improve-cloud');
  const label = root.querySelector('#improve-cloud-label');
  const spinner = root.querySelector('#improve-cloud-spinner');
  const banner = root.querySelector('#cloud-send');
  const title = root.querySelector('#cloud-send-title');
  const detail = root.querySelector('#cloud-send-detail');
  const retry = root.querySelector('#cloud-send-retry');
  const dismiss = root.querySelector('#cloud-send-dismiss');
  const technical = root.querySelector('#cloud-send-tech');
  const technicalBody = root.querySelector('#cloud-send-tech-body');
  if (
    !(button instanceof HTMLButtonElement)
    || !(label instanceof HTMLElement)
    || !(spinner instanceof HTMLElement)
    || !(banner instanceof HTMLElement)
    || !(title instanceof HTMLElement)
    || !(detail instanceof HTMLElement)
    || !(retry instanceof HTMLButtonElement)
    || !(dismiss instanceof HTMLButtonElement)
  ) {
    return null;
  }
  return {
    button,
    label,
    spinner,
    banner,
    title,
    detail,
    retry,
    dismiss,
    technical: technical instanceof HTMLDetailsElement ? technical : null,
    technicalBody: technicalBody instanceof HTMLElement ? technicalBody : null,
  };
}

export function applyCloudSendPhase(els: CloudSendElements, phase: CloudSendPhase, detail = '', trigger: 'improve' | 'retry' = 'improve'): void {
  const busy = phase === 'preparing' || phase === 'pending' || phase === 'approval';
  els.button.disabled = busy;
  const improveBusy = busy && trigger === 'improve';
  const retryBusy = busy && trigger === 'retry';
  els.button.setAttribute('aria-busy', String(improveBusy));
  els.button.setAttribute('aria-disabled', busy ? 'true' : 'false');
  const title = phase === 'preparing' ? 'Preparing prompts…'
    : phase === 'approval' ? `Waiting for ${detail} approval…`
    : phase === 'pending' && detail ? `Processing ${detail}…` : CLOUD_SEND_PENDING_LABEL;
  els.label.textContent = improveBusy ? title : CLOUD_SEND_IDLE_LABEL;
  els.spinner.hidden = !improveBusy || phase === 'approval';
  els.retry.disabled = busy;
  els.retry.setAttribute('aria-busy', String(retryBusy));
  els.retry.textContent = retryBusy ? (phase === 'approval' ? 'Waiting for approval…' : 'Retrying…') : 'Retry';
  els.banner.hidden = phase === 'idle';
  els.banner.classList.toggle('is-error', phase === 'error');
  els.banner.classList.toggle('is-success', phase === 'success');
  els.retry.hidden = phase !== 'error' && !retryBusy;
  els.dismiss.hidden = phase !== 'success';
  const code = phase === 'error' ? detail.match(/ \(([a-z0-9/-]+)\)$/i)?.[1] : undefined;
  const technical = code ?? '';
  if (els.technical) {
    els.technical.hidden = phase !== 'error' || technical.length === 0;
    els.technical.open = false;
  }
  if (els.technicalBody) {
    els.technicalBody.textContent = technical;
  }
  const status = els.banner.ownerDocument.getElementById('analysis-status');
  if (status) {
    status.hidden = busy || phase === 'error';
  }
  if (busy) {
    els.title.textContent = title;
    els.detail.textContent = CLOUD_SEND_PENDING_DETAIL;
  } else if (phase === 'success') {
    els.title.textContent = CLOUD_SEND_SUCCESS_TITLE;
    els.detail.textContent = CLOUD_SEND_SUCCESS_DETAIL;
  } else if (phase === 'error') {
    els.title.textContent = CLOUD_SEND_ERROR_TITLE;
    const reason = code ? detail.slice(0, -(code.length + 3)) : detail;
    els.detail.textContent = !reason || reason === CLOUD_SEND_ERROR_MESSAGE
      ? CLOUD_SEND_ERROR_BODY : `${reason} Your previous results are still here.`;
  }
}

export function createCloudSendSession(
  els: CloudSendElements,
  options: {
    setTimer?: (callback: () => void, ms: number) => number;
    clearTimer?: (id: number) => void;
    onDismissed?: () => void;
  } = {},
): CloudSendSession {
  const setTimer = options.setTimer ?? ((callback, ms) => window.setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((id) => window.clearTimeout(id));
  let phase: CloudSendPhase = 'idle';
  let ticket = 0;
  let trigger: 'improve' | 'retry' = 'improve';
  let hideTimer: number | null = null;

  function clearTimers(): void {
    if (hideTimer !== null) {
      clearTimer(hideTimer);
      hideTimer = null;
    }
  }

  function show(next: CloudSendPhase, message = ''): void {
    phase = next;
    applyCloudSendPhase(els, next, message, trigger);
  }

  return {
    startPending(initiator = 'improve') {
      trigger = initiator;
      clearTimers();
      ticket += 1;
      show('preparing');
      return ticket;
    },
    waiting(current, stage) {
      if (current === ticket && (phase === 'preparing' || phase === 'pending' || phase === 'approval')) show('approval', stage);
    },
    processing(current, stage) {
      if (current === ticket && (phase === 'preparing' || phase === 'pending' || phase === 'approval')) show('pending', stage);
    },
    succeed(current) {
      if (current !== ticket || (phase !== 'preparing' && phase !== 'pending' && phase !== 'approval')) {
        return;
      }
      clearTimers();
      show('success');
      hideTimer = setTimer(() => {
        if (ticket === current && phase === 'success') {
          show('idle');
          options.onDismissed?.();
        }
      }, 8000);
    },
    fail(current, message = CLOUD_SEND_ERROR_MESSAGE) {
      if (current !== ticket || (phase !== 'preparing' && phase !== 'pending' && phase !== 'approval')) {
        return;
      }
      clearTimers();
      show('error', message);
    },
    dismiss() {
      if (phase !== 'success') {
        return;
      }
      clearTimers();
      show('idle');
      options.onDismissed?.();
    },
    reset() {
      clearTimers();
      ticket += 1;
      show('idle');
    },
    phase: () => phase,
  };
}
