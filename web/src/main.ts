import { beforeDeadline, LOCAL_ANALYSIS_MS, MODEL_CALL_MS, PDF_DEADLINE_MS, StatementDeadlineError, modelAttemptPending, runModelAttempt } from './statement-deadline';
import {
  analyzeTransactions,
  prepareCategorization,
  type AnalyzedTransaction,
} from './analyze/categorize';
import type { TextModel } from './analyze/gated-model';
import { createApprovedModel } from './analyze/approved-model';
import { firebaseHybridInsightsModel, firebaseOnDeviceInsightsModel } from './analyze/firebase-insights';
import { firebaseHybridMerchantModel, firebaseOnDeviceMerchantModel } from './analyze/firebase-model';
import { resetCloudWarn } from './app-check-binding';
import { resolveAnalysisAccess, type AnalysisAccess } from './app-check-init';
import { createCloudLog, type CloudLogEntry } from './cloud-log';
import {
  browserAvailabilitySources,
  probeDeviceAvailability,
  readBrowserLanguageModel,
  type DeviceAvailability,
} from './device/availability';
import { downloadOnDeviceModel } from './device/download';
import {
  browserPrefsStore,
  prefsAfterDismiss,
  readOnboardingPrefs,
  shouldNag,
  writeOnboardingPrefs,
} from './device/prefs';
import { CLOUD_FAILED_ALERT, safeTechnicalDetail, type Delivery } from './compliance/cloud-outcome';
import { CloudNotSentError, IMAGE_NOT_SENT_MESSAGE, UNCONSENTED_CLOUD_MESSAGE, UserFacingError } from './compliance/errors';
import { parseCloudFallback } from './compliance/cloud-gate';
import {
  appCheckDecision,
  FIREBASE_NOT_CONFIGURED_MESSAGE,
  getFirebaseApp,
  missingFirebaseEnv,
  prepareOnDeviceModel,
} from './firebase';
import { flagsFromStrings, LOCAL_FLAG_DEFAULTS, type FeatureFlags } from './flags/flags';
import { readRemoteFlagValues } from './flags/load-flags';
import { runHybridDemo } from './hybrid-demo';
import { createInsights } from './insights/create-insights';
import type { Anomaly } from './insights/anomalies';
import { isBrowserOnline } from './offline';
import { registerAppShell } from './pwa';
import { extractPdfLines } from './pdf/extract-text';
import { renderPdfPageImage } from './pdf/render-page';
import { SAMPLE_STATEMENT_LINES } from './parse/sample-statement';
import { parseStatementLines } from './parse/statement';
import { collectStatementLines, pageNeedsScan } from './scan/collect';
import { firebaseHybridScanModel, firebaseOnDeviceScanModel } from './scan/firebase-scan';
import { runScanWithConsent } from './scan/gated-scan';
import { imageFileToScan, isImageFile, scanImagePreviewUrl, type ScanImage } from './scan/image';
import { scanBlockedMessage } from './scan/policy';
import { buildScanPrompt, parseScanLinesResponse } from './scan/prompt';
import { formatInferenceSource } from './inference-source';
import { cloudAskFrom, composeAnalysisCopy, insightsSentence } from './ui/analysis-status';
import { renderCloudLog } from './ui/render-cloud-log';
import {
  markDashboardStale,
  renderDashboard,
  renderTransactionRows,
  resetDashboard,
  type DashboardView,
} from './ui/render-dashboard';
import { renderOnboarding } from './ui/render-onboarding';
import { afterNextPaint, markReadingScan } from './ui/scan-status';
import { askDemoTerms } from './ui/consent-dialog';
import {
  CLOUD_SEND_ERROR_MESSAGE,
  cloudBannerOutcome,
  cloudSendElements,
  createCloudSendSession,
  devCloudFailureRequested,
  type CloudSendSession,
} from './ui/cloud-send';
import { createDemoEntry, setDemoFeedback, wireDemoEntry } from './ui/demo-entry';
import { openSortPopover } from './ui/source-badge';
import { isDemoStatementFile, setDemoStatementLink } from './ui/demo-statement-link';
import { bindAppNav, focusUploadZone, showResultsView } from './ui/router';
import { mountCompliance } from './ui/shell';
import { readConsent, readSessionConsent } from './compliance/consent-store';
import { readFirstRun } from './i18n/locale';
import type { SortContext } from './ui/source-explain';

const configStatus = requireElement('config-status');
const offlineStatus = requireElement('offline-status');
const downloadButton = requireButton('download-model');
const dismissButton = requireButton('dismiss-onboarding');
const onboardingStatus = requireElement('onboarding-status');
const dropZone = requireElement('drop-zone');
const pdfInput = requireInput('pdf-file');
const pdfStatus = requireElement('pdf-status');
const analysisProgress = requireElement('analysis-progress');
const uploadProgress = requireElement('upload-progress');
const uploadStage = requireElement('upload-stage');
const uploadSpinner = requireElement('upload-spinner');
const cancelUpload = requireButton('cancel-upload');
const pdfLines = requireElement('pdf-lines');
const loadSampleButton = requireButton('load-sample');
requireButton('load-demo');
const loadDemoScanButton = requireButton('load-demo-scan');
const categoryFilter = requireSelect('category-filter');
const demoButton = requireButton('run-demo');
const demoStatus = requireElement('demo-status');
const inferenceRow = requireElement('inference-row');
const inferenceTag = requireElement('inference-tag');
const inferenceRaw = requireElement('inference-raw');
const demoResult = requireElement('demo-result');

const compliance = mountCompliance({
  useCloud: () => currentAccess().useCloud,
  onCleared() {
    manualUpload?.abort();
    uploadProgress.hidden = true;
    analysisGeneration += 1;
    lastAnalysisLines = null;
    cloudSend?.reset();
    cloudLog.clear();
    renderCloudLog(cloudLog.list());
    currentTransactions = [];
    currentAnomalies = [];
    lastView = null;
    resetDashboard();
    pdfStatus.replaceChildren();
    pdfStatus.classList.remove('is-error', 'is-reading');
    pdfLines.replaceChildren();
    setDemoStatementLink(document, false);
    demoStatus.replaceChildren();
    demoStatus.classList.remove('is-error');
    demoResult.textContent = '';
    inferenceRow.hidden = true;
  },
});
const demoEntry = createDemoEntry({
  termsAccepted: () => readFirstRun(localStorage) !== null,
  available: () => !analysisRunning,
  onTermsWait(trigger, waiting) {
    setDemoFeedback(trigger, 'Review terms…', waiting ? 'Waiting for terms acceptance.' : '', waiting);
    if (!waiting) trigger.focus();
  },
  async startDemo(trigger) {
    await runExclusive(async () => {
      activeDemoTrigger = trigger;
      if (trigger) setDemoFeedback(trigger, 'Loading demo…', 'Loading the fictional demo statement.');
      try {
        const ok = await loadDemoFile('/demo/demo-statement.pdf', 'demo-statement.pdf', 'application/pdf');
        if (trigger) setDemoFeedback(trigger, '', ok ? '' : 'The demo could not be analyzed. Try again.', false);
      } finally {
        activeDemoTrigger = undefined;
      }
    });
  },
  askTerms: () => askDemoTerms(),
  acceptTerms() {
    compliance.acceptFirstRun();
  },
});
wireDemoEntry(document, demoEntry);
bindAppNav(document);
for (const id of ['hero-upload', 'empty-upload']) {
  document.getElementById(id)?.addEventListener('click', () => {
    if (window.location.hash !== '#upload') {
      window.location.hash = '#upload';
    }
    focusUploadZone(dropZone);
  });
}
document.getElementById('privacy-info')?.addEventListener('click', () => {
  const button = document.getElementById('privacy-info');
  const body = document.getElementById('privacy-details-body')?.textContent?.trim() ?? '';
  if (button instanceof HTMLElement) {
    openSortPopover(button, {
      title: 'Privacy details',
      body,
      action: null,
      actionLabel: null,
    });
  }
});
document.getElementById('improve-cloud')?.addEventListener('click', () => {
  void improveWithCloud();
});
document.getElementById('cloud-send-retry')?.addEventListener('click', () => {
  void improveWithCloud('retry');
});
document.getElementById('cloud-send-dismiss')?.addEventListener('click', () => {
  cloudSend?.dismiss();
});
document.addEventListener('cardlens-retry-cloud', () => {
  void improveWithCloud();
});
const cloudSend = bindCloudSend();
const cloudLog = createCloudLog();
let currentTransactions: AnalyzedTransaction[] = [];
let currentAnomalies: Anomaly[] = [];
let featureFlags: FeatureFlags = { ...LOCAL_FLAG_DEFAULTS };
let lastView: DashboardView | null = null;
let deviceAvailability: DeviceAvailability = 'unknown';
let onboardingFrozen = false;
let lastAnalysisLines: string[] | null = null;
let lastAnalysisLabel = '';
let analysisRunning = false;
let manualUpload: AbortController | undefined;
let activeDemoTrigger: HTMLButtonElement | undefined;
let analysisGeneration = 0;

paintDevChrome();
showBanner(currentAccess().banner);
bindOffline();
registerAppShell();
renderCloudLog(cloudLog.list());
paintOnboarding(readOnboardingPrefs(browserPrefsStore()).lastAvailability ?? 'unknown');
void boot();

downloadButton.addEventListener('click', () => {
  void onDownload();
});

dismissButton.addEventListener('click', () => {
  onDismiss();
});

pdfInput.addEventListener('change', () => {
  const file = pdfInput.files?.[0];
  pdfInput.value = '';
  if (file) void startManualUpload(file);
});

cancelUpload.addEventListener('click', () => manualUpload?.abort());

dropZone.addEventListener('dragover', (event) => {
  event.preventDefault();
  dropZone.classList.add('is-dragging');
});

dropZone.addEventListener('dragleave', () => {
  dropZone.classList.remove('is-dragging');
});

dropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  dropZone.classList.remove('is-dragging');
  const file = event.dataTransfer?.files[0];
  if (file) {
    void startManualUpload(file);
  }
});

loadSampleButton.addEventListener('click', () => {
  void runExclusive(async () => {
    pdfLines.replaceChildren();
    setDemoStatementLink(document, false);
    markDashboardStale();
    await runAnalysis(SAMPLE_STATEMENT_LINES, 'Sample statement');
  });
});

loadDemoScanButton.addEventListener('click', () => {
  void runExclusive(() => loadDemoFile('/demo/demo-statement-scan.jpg', 'demo-statement-scan.jpg', 'image/jpeg'));
});

categoryFilter.addEventListener('change', () => {
  renderTransactionRows(currentTransactions, categoryFilter.value, currentAnomalies);
});

demoButton.addEventListener('click', () => {
  void onDemo();
});

async function boot(): Promise<void> {
  if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('preview')) {
    const { applyDevPreview } = await import('./preview');
    onboardingFrozen = await applyDevPreview(window.location.search);
  }
  if (!onboardingFrozen) {
    await refreshAvailability();
  }
  try {
    const app = missingFirebaseEnv().length === 0 ? getFirebaseApp() : null;
    const remote = await readRemoteFlagValues(app);
    if (!remote) {
      featureFlags = { ...LOCAL_FLAG_DEFAULTS };
      compliance.setRemote({ fetched: false, value: null });
    } else {
      featureFlags = flagsFromStrings({
        monthComparison: remote.monthComparison,
        notableDeltaPercent: remote.notableDeltaPercent,
      });
      compliance.setRemote({ fetched: true, value: parseCloudFallback(remote.cloudFallback) });
    }
  } catch {
    featureFlags = { ...LOCAL_FLAG_DEFAULTS };
    compliance.setRemote({ fetched: false, value: null });
  }
  if (lastView) {
    showDashboard(lastView);
  }
}

async function refreshAvailability(): Promise<void> {
  const availability = await probeDeviceAvailability(browserAvailabilitySources());
  deviceAvailability = availability;
  if (availability !== 'unknown') {
    const prefs = readOnboardingPrefs(browserPrefsStore());
    writeOnboardingPrefs(browserPrefsStore(), { ...prefs, lastAvailability: availability });
  }
  paintOnboarding(availability);
}

function paintOnboarding(
  availability: DeviceAvailability,
  extras: { progress?: number | null; error?: string | null; nag?: boolean } = {},
): void {
  deviceAvailability = availability;
  const prefs = readOnboardingPrefs(browserPrefsStore());
  renderOnboarding({
    availability,
    nag: extras.nag ?? shouldNag(availability, prefs),
    progress: extras.progress ?? null,
    error: extras.error ?? null,
  });
}

async function onDownload(): Promise<void> {
  const previous = deviceAvailability;
  paintOnboarding('downloading', { progress: 0, nag: false });
  try {
    await downloadOnDeviceModel({
      initializeDeviceModel: missingFirebaseEnv().length === 0
        ? (progress) => prepareOnDeviceModel(progress)
        : null,
      languageModel: readBrowserLanguageModel(),
      onProgress(progress) {
        paintOnboarding('downloading', { progress, nag: false });
      },
    });
    const availability = await probeDeviceAvailability(browserAvailabilitySources());
    if (availability !== 'unknown') {
      const prefs = readOnboardingPrefs(browserPrefsStore());
      writeOnboardingPrefs(browserPrefsStore(), { ...prefs, lastAvailability: availability });
    }
    if (availability === 'downloading') {
      paintOnboarding('downloading', { progress: null, nag: false });
    } else if (availability === 'available') {
      paintOnboarding(availability);
    } else {
      paintOnboarding(availability, {
        error: 'The on-device model is still not ready. Keyword rules are still categorizing on this device.',
      });
    }
  } catch (error) {
    const availability = previous === 'downloading' || previous === 'available' ? 'downloadable' : previous;
    paintOnboarding(availability, { error: errorMessage(error) });
  }
  focusElement(onboardingStatus);
}

function onDismiss(): void {
  const prefs = prefsAfterDismiss(readOnboardingPrefs(browserPrefsStore()), deviceAvailability);
  writeOnboardingPrefs(browserPrefsStore(), { ...prefs, lastAvailability: deviceAvailability });
  paintOnboarding(deviceAvailability, { nag: false });
  focusElement(onboardingStatus);
}

async function loadDemoFile(url: string, name: string, type: string): Promise<boolean> {
  markDashboardStale();
  setDemoStatementLink(document, false);
  setStatus(pdfStatus, `Loading ${name}…`, 'info');
  pdfLines.replaceChildren();
  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Could not load the demo file ${name}.`);
    }
    const file = new File([await response.blob()], name, { type });
    const demoPdf = isDemoStatementFile(name) && type === 'application/pdf';
    return await onIncomingFile(file, demoPdf ? 'demo-pdf' : 'other');
  } catch (error) {
    showFailure(pdfStatus, error);
    focusElement(pdfStatus);
    return false;
  }
}

async function startManualUpload(file: File): Promise<void> {
  await runExclusive(async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const generation = analysisGeneration;
    manualUpload = controller;
    uploadProgress.hidden = false;
    uploadSpinner.hidden = false;
    cancelUpload.hidden = false;
    pdfInput.disabled = true;
    uploadStage.textContent = 'Opening statement…';
    uploadProgress.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    cancelUpload.focus({ preventScroll: true });
    try {
      if (file.size > 30 * 1024 * 1024) {
        throw new UserFacingError('This file is too large. Try a statement smaller than 30 MB.');
      }
      signal.throwIfAborted();
      if (await onIncomingFile(file, 'upload', signal)) {
        setDemoStatementLink(document, false);
        uploadProgress.hidden = true;
      }
    } catch (error) {
      if (generation === analysisGeneration && !signal.aborted) {
        uploadStage.textContent = error instanceof UserFacingError ? error.message : 'Could not read this statement.';
      }
    } finally {
      if (generation === analysisGeneration && signal.aborted) {
        uploadStage.textContent = 'Statement processing canceled.';
      }
      if (pdfStatus.classList.contains('is-reading')) setStatus(pdfStatus, '', 'info');
      manualUpload = undefined;
      pdfInput.disabled = false;
      uploadSpinner.hidden = true;
      cancelUpload.hidden = true;
      if (uploadProgress.hidden === false && generation === analysisGeneration) pdfInput.focus({ preventScroll: true });
    }
  });
}

async function onIncomingFile(file: File, source: 'upload' | 'demo-pdf' | 'other' = 'upload', signal?: AbortSignal): Promise<boolean> {
  if (!signal) setDemoStatementLink(document, source === 'demo-pdf');
  if (isImageFile(file)) {
    return onImage(file, signal);
  }
  if (!isPdf(file)) {
    const message = 'Choose a PDF or a scanned image (PNG, JPEG, or WebP).';
    if (signal) uploadStage.textContent = message;
    else setStatus(pdfStatus, message, 'error');
    return false;
  }
  return onPdf(file, signal);
}

async function onImage(file: File, signal?: AbortSignal): Promise<boolean> {
  if (!signal) {
    markDashboardStale();
    setStatus(pdfStatus, `Reading scan ${file.name}…`, 'info');
    pdfLines.replaceChildren();
  }
  try {
    if (signal) uploadStage.textContent = 'Reading scanned image…';
    const lines = await beforeDeadline(signal, PDF_DEADLINE_MS, async (active) => {
      const image = await imageFileToScan(file);
      active.throwIfAborted();
      return transcribe(image, file.name, active);
    }, 'Reading this image took too long. Try a text PDF.');
    if (!(await runAnalysis(lines, file.name, undefined, signal)).ok) return false;
    renderPages([lines]);
    setStatus(pdfStatus, `${file.name}: scanned image. The picture was the model input.`, 'info');
    return true;
  } catch (error) {
    if (signal) {
      if (!signal.aborted) uploadStage.textContent = error instanceof UserFacingError || error instanceof StatementDeadlineError
        ? error.message : 'Could not read this image. Try a text PDF.';
    } else {
      showFailure(pdfStatus, error);
      focusElement(pdfStatus);
    }
    return false;
  }
}

async function onPdf(file: File, signal?: AbortSignal): Promise<boolean> {
  if (!signal) {
    markDashboardStale();
    setStatus(pdfStatus, `Reading ${file.name}…`, 'info');
    pdfLines.replaceChildren();
  }
  if (activeDemoTrigger) setDemoFeedback(activeDemoTrigger, 'Reading demo…', 'Reading the demo PDF.');
  try {
    if (signal) uploadStage.textContent = 'Reading PDF pages…';
    const { extracted, collected } = await beforeDeadline(signal, PDF_DEADLINE_MS, async (active) => {
      const extracted = await extractPdfLines(file, active, (page, total) => {
        if (signal && !active.aborted) uploadStage.textContent = `Reading PDF page ${page} of ${total}…`;
      });
      active.throwIfAborted();
      const collected = await collectStatementLines(extracted, async (pageNumber) => {
        active.throwIfAborted();
        if (signal) uploadStage.textContent = `Reading scanned page ${pageNumber}…`;
        const image = await renderPdfPageImage(file, pageNumber, active);
        active.throwIfAborted();
        return transcribe(image, `${file.name} page ${pageNumber}`, active);
      });
      active.throwIfAborted();
      return { extracted, collected };
    }, 'Reading this PDF took too long. Try a smaller text PDF.');
    signal?.throwIfAborted();
    if (signal && collected.warnings.length > 0) {
      throw new UserFacingError('Some PDF pages could not be read. No totals were calculated. Try a text PDF.');
    }
    if (!(await runAnalysis(collected.pages.flat(), file.name, undefined, signal)).ok) return false;
    const scanned = extracted.filter((lines) => pageNeedsScan(lines)).length;
    setStatus(pdfStatus, [
      `${file.name}: ${extracted.length} page${extracted.length === 1 ? '' : 's'}.`,
      scanned === 0 ? 'Text stayed in the browser.' : `${scanned} image-only page${scanned === 1 ? '' : 's'} needed a model.`,
      ...collected.warnings,
    ].join(' '), 'info');
    renderPages(collected.pages);
    return true;
  } catch (error) {
    if (signal) {
      if (!signal.aborted) {
        const message = error instanceof StatementDeadlineError || (error instanceof Error && error.message.startsWith('This PDF has too many pages'))
          ? error.message : 'Could not read this PDF. Try a text PDF with readable transaction rows.';
        uploadStage.textContent = error instanceof UserFacingError ? error.message : message;
      }
    } else {
      showFailure(pdfStatus, error);
      focusElement(pdfStatus);
    }
    return false;
  }
}

async function transcribe(image: ScanImage, label: string, signal?: AbortSignal): Promise<string[]> {
  const generation = analysisGeneration;
  signal?.throwIfAborted();
  if (!manualUpload) markReadingScan(pdfStatus, label);
  await afterNextPaint();
  signal?.throwIfAborted();
  const online = isBrowserOnline();
  const access = currentAccess();
  const gate = compliance.cloudDecision(online);
  if (!access.useOnDevice) {
    throw new Error(scanBlockedMessage({
      configured: false,
      online,
      allowCloud: false,
      cloudDisabled: access.block === 'cloud-disabled',
    }));
  }
  const prompt = buildScanPrompt();
  const preview = scanImagePreviewUrl(image);
  const payloadText = JSON.stringify({
    prompt,
    image: {
      label,
      mimeType: image.mimeType,
      byteLength: image.byteLength,
      note: 'The image below is the exact model input. A scan cannot be text-redacted.',
    },
  }, null, 2);
  const blockedMessage = gate.reason === 'app-check'
    ? scanBlockedMessage({ configured: true, online, allowCloud: false, cloudDisabled: true })
    : gate.reason === 'offline'
      ? scanBlockedMessage({ configured: true, online, allowCloud: false })
      : gate.enabled
        ? scanBlockedMessage({ configured: true, online, allowCloud: true })
        : scanBlockedMessage({ configured: true, online, allowCloud: false, regionBlocked: true });
  let delivery: Delivery = 'local';
  let source: ReturnType<typeof formatInferenceSource> = 'UNKNOWN';
  try {
    const outcome = await runScanWithConsent({
      onDevice: () => beforeDeadline(signal, MODEL_CALL_MS, (active) =>
        runModelAttempt(() => firebaseOnDeviceScanModel().generateContent({ prompt, image }, active))),
      openHybrid: async () => {
        delivery = 'failed-before-send';
        const model = await firebaseHybridScanModel();
        signal?.throwIfAborted();
        if (!compliance.cloudDecision(isBrowserOnline()).enabled || readConsent(localStorage).preference === 'never') {
          throw new CloudNotSentError(blockedMessage);
        }
        return runModelAttempt(() => {
          delivery = 'unknown';
          return model.generateContent({ prompt, image }, signal);
        });
      },
      regionAllowed: gate.regionAllowed,
      cloudFallbackEnabled: gate.cloudFallbackEnabled,
      blockedMessage,
      requestConsent: () => {
        signal?.throwIfAborted();
        if (modelAttemptPending()) {
          throw new CloudNotSentError('A previous model request is still running. Try a text PDF.');
        }
        return compliance.requestImageConsent(preview, signal);
      },
    });
    source = formatInferenceSource(outcome.inferenceSource);
    delivery = outcome.sentToCloud ? 'sent' : source === 'ON_DEVICE' ? 'local' : 'unknown';
    signal?.throwIfAborted();
    const lines = parseScanLinesResponse(outcome.text);
    record({
      purpose: 'scan',
      inferenceSource: source,
      sentToCloud: outcome.sentToCloud,
      delivery,
      report: { findings: [], total: 0 },
      payloadText,
      note: outcome.sentToCloud
        ? 'Scanned image sent to the cloud after you agreed. It cannot be text-redacted. It was not retried.'
        : delivery === 'local' ? 'Scanned image stayed on this device.' : 'Scan delivery could not be confirmed.',
      imagePreviewUrl: preview,
    });
    return lines;
  } catch (error) {
    if (signal?.aborted && (generation !== analysisGeneration || delivery !== 'unknown')) {
      URL.revokeObjectURL(preview);
      signal.throwIfAborted();
    }
    let message = 'The scan could not be read. Try a text PDF, or try again later.';
    if (error instanceof CloudNotSentError) {
      delivery = error.message === IMAGE_NOT_SENT_MESSAGE ? 'declined'
        : error.message === UNCONSENTED_CLOUD_MESSAGE ? 'sent' : 'blocked';
      message = error.message;
    } else if (delivery === 'unknown') {
      message = 'The scan could not be read. Cloud delivery could not be confirmed.';
    } else if (delivery === 'sent') {
      message = 'The image was sent to the cloud, but the response could not be read.';
    }
    record({
      purpose: 'scan',
      inferenceSource: source,
      sentToCloud: delivery === 'sent',
      delivery,
      report: { findings: [], total: 0 },
      payloadText,
      note: message,
      imagePreviewUrl: preview,
    });
    throw new UserFacingError(message);
  }
}

async function runExclusive(task: () => Promise<unknown>): Promise<void> {
  if (analysisRunning) return;
  analysisRunning = true;
  try {
    await task();
  } finally {
    analysisRunning = false;
  }
}

async function improveWithCloud(trigger: 'improve' | 'retry' = 'improve'): Promise<void> {
  await runExclusive(async () => {
    if (!lastAnalysisLines?.length) return;
    resetCloudWarn();
    const ticket = cloudSend?.startPending(trigger);
    const result = await runAnalysis(lastAnalysisLines, lastAnalysisLabel, ticket ?? 0);
    if (ticket === undefined) return;
    if (result.ok) {
      cloudSend?.succeed(ticket);
    } else {
      cloudSend?.fail(ticket, result.message ?? CLOUD_SEND_ERROR_MESSAGE);
    }
  });
}

function bindCloudSend(): CloudSendSession | null {
  const els = cloudSendElements(document);
  return els ? createCloudSendSession(els) : null;
}

async function runAnalysis(lines: readonly string[], label: string, ticket?: number, signal?: AbortSignal): Promise<{ ok: boolean; message: string | null }> {
  const allowCloud = ticket !== undefined;
  const generation = analysisGeneration;
  const analysisStatus = requireElement('analysis-status');
  const dashboard = requireElement('dashboard');
  const progress = (message: string) => {
    if (allowCloud) return;
    if (signal) {
      if (!signal.aborted) uploadStage.textContent = message;
    } else if (activeDemoTrigger) {
      setDemoFeedback(activeDemoTrigger, 'Analyzing demo…', message);
    } else {
      const status = window.location.hash === '#results' ? analysisStatus : analysisProgress;
      setStatus(status, message, 'info');
    }
  };
  if (!allowCloud && !signal) cloudSend?.reset();
  progress('Parsing statement transactions…');
  dashboard.setAttribute('aria-busy', 'true');
  try {
    if (allowCloud && devCloudFailureRequested()) {
      throw new Error('Cloud AI did not respond.');
    }
    if (!allowCloud && !signal) await afterNextPaint();
    signal?.throwIfAborted();
    if (signal && (lines.length > 15_000 || lines.some((line) => line.length > 4_000))) {
      throw new UserFacingError('This statement layout is too large to analyze safely. Try a smaller text PDF.');
    }
    const parsed = parseStatementLines(lines);
    if (signal && parsed.length === 0) {
      throw new UserFacingError('Unsupported statement format. No readable transaction rows were found, so no totals were calculated.');
    }
    const localDeadline = performance.now() + LOCAL_ANALYSIS_MS;
    let localFailed = false;
    const online = isBrowserOnline();
    const access = currentAccess();
    showBanner(access.banner);
    const prepared = prepareCategorization(parsed, lines);
    const canTryLocal = !allowCloud && access.useOnDevice && parsed.length > 0;
    // The SDK requests English text capability. Availability does not certify Hebrew input.
    let localSkip = canTryLocal && parsed.some(({ merchant }) => /\p{Script=Hebrew}/u.test(merchant))
      ? 'The on-device model is configured for English. Local rules were used for Hebrew merchant text.'
      : '';
    if (canTryLocal && !localSkip && prepared.batches.some(({ prompt }) => !fitsLocalPrompt(prompt))) {
      localSkip = 'The categorization input exceeded the on-device prompt budget. Local rules were used.';
    }
    if (canTryLocal && !localSkip && modelAttemptPending()) {
      localSkip = 'A previous model request is still running. Local rules were used.';
    }
    if (canTryLocal && !localSkip) progress('Checking on-device AI availability…');
    const localReady = canTryLocal && !localSkip
      && await beforeDeadline(signal, 2_000, () => probeDeviceAvailability(browserAvailabilitySources()))
        .then((availability) => availability === 'available', () => { localFailed = true; return false; });
    signal?.throwIfAborted();
    const localModel = (model: TextModel): TextModel => ({
      async generateContent(prompt) {
        try {
          const remaining = Math.min(MODEL_CALL_MS, localDeadline - performance.now());
          if (!fitsLocalPrompt(prompt)) {
            localSkip = 'An input exceeded the on-device prompt budget. Local results are shown.';
            throw new Error('Local model unavailable.');
          }
          if (localFailed || remaining <= 0) throw new Error('Local model unavailable.');
          return await beforeDeadline(signal, remaining, () => runModelAttempt(() => onlyOnDevice(model).generateContent(prompt)));
        } catch {
          localFailed = true;
          throw new Error('Local model unavailable.');
        }
      },
    });
    const approval = (purpose: 'categorization' | 'insights') => {
      const stage = purpose === 'categorization' ? 'categorization' : 'spending insights';
      return {
        async ask(preview: string) {
          cloudSend?.waiting(ticket ?? 0, stage);
          return compliance.requestTextConsent(preview, purpose);
        },
        onProcessing() {
          cloudSend?.processing(ticket ?? 0, stage);
        },
        blockReason(approved: boolean) {
          if (generation !== analysisGeneration) return 'The statement was cleared.';
          if (modelAttemptPending()) return 'A previous model request is still running. Try again later.';

          const gate = compliance.cloudDecision(isBrowserOnline());
          if (!gate.enabled) return gate.message;
          const consent = readConsent(localStorage);
          const session = readSessionConsent(sessionStorage);
          if (consent.preference === 'never' || session.text === 'off' || (approved && session.text !== 'granted')) {
            return 'Cloud text analysis is off in Settings.';
          }
          return null;
        },
      };
    };
    const model = allowCloud
      ? createApprovedModel({
        ...approval('categorization'),
        batch: prepared.batches.map((batch) => batch.prompt),
        openHybrid: () => trackedHybrid(firebaseHybridMerchantModel()),
      })
      : localReady ? localModel(firebaseOnDeviceMerchantModel()) : null;
    progress(localReady ? 'Categorizing transactions with on-device AI…' : 'Categorizing transactions with local rules…');
    let analysis = await analyzeTransactions(parsed, { lines, model, prepared });
    signal?.throwIfAborted();
    const categorizationFailed = analysis.calls.some((call) => call.outcome !== 'ok' || call.delivery === 'unknown');
    if (!allowCloud && categorizationFailed) {
      localFailed = true;
      progress('Finishing categorization with local rules…');
      analysis = await analyzeTransactions(parsed, { lines, prepared });
    }
    const insightsModel = allowCloud && parsed.length > 0 && !categorizationFailed
      ? createApprovedModel({ ...approval('insights'), openHybrid: () => trackedHybrid(firebaseHybridInsightsModel()) })
      : localReady && !localFailed ? localModel(firebaseOnDeviceInsightsModel()) : null;
    progress(insightsModel ? 'Generating insights with on-device AI…' : 'Preparing local spending insights…');
    const insights = await createInsights({
      lines,
      aggregates: analysis.aggregates,
      subscriptions: analysis.subscriptions,
      transactions: analysis.transactions,
      anomalies: analysis.anomalies,
      model: insightsModel,
      online,
    });
    signal?.throwIfAborted();
    if (generation !== analysisGeneration) return { ok: false, message: 'The statement was cleared.' };
    recordAnalysis(analysis, insights, allowCloud);
    const outcomes = analysis.calls.map((call) => call.outcome === 'ok' && call.delivery === 'unknown'
      ? 'failed' : call.outcome);
    const insightsOutcome = insights.outcome === 'ok' && insights.delivery === 'unknown'
      ? 'failed' : insights.outcome;
    const sentToCloud = analysis.calls.some((call) => call.delivery === 'sent') || insights.sentToCloud;
    if (allowCloud) {
      const detail = analysis.calls.find((call) => call.technicalDetail)?.technicalDetail
        ?? insights.detail
        ?? analysis.calls.find((call) => call.outcome !== 'ok')?.detail
        ?? (insightsOutcome === 'declined' ? 'Spending insights were declined. The insights prompt was not sent.'
          : insightsOutcome === 'blocked' ? insights.note : null);
      const outcome = cloudBannerOutcome({
        modelInvoked: analysis.sent || insights.outcome !== 'skipped',
        callOutcomes: outcomes,
        callDetail: detail,
        sentToCloud,
        sources: analysis.transactions.map((row) => row.inferenceSource),
        insightsOutcome,
      });
      if (!outcome.ok) return outcome;
    } else {
      lastAnalysisLines = [...lines];
      lastAnalysisLabel = label;
      if (signal) cloudSend?.reset();
    }
    currentTransactions = analysis.transactions;
    currentAnomalies = analysis.anomalies;
    const cloudAsk = allowCloud ? cloudAskFrom({ outcomes, sentToCloud, insightsOutcome }) : 'not-asked';
    const copy = composeAnalysisCopy({
      label: /demo-statement\.pdf/i.test(label) ? 'Demo statement' : label,
      count: parsed.length === 0 ? 0 : analysis.transactions.length,
      sources: analysis.transactions.map((row) => row.inferenceSource),
      cloudAsk,
      insightsSentence: insightsSentence(insights.inferenceSource, insights.sentToCloud),
      deliveryUncertain: allowCloud && (
        analysis.calls.some((call) => call.delivery === 'unknown') || insights.delivery === 'unknown'
      ),
    });
    const cloudDetail = technicalDetails(analysis, insights);
    showDashboard({
      status: [
        copy.status,
        localSkip || (!allowCloud && (localFailed || insights.outcome === 'failed')
          ? 'On-device AI could not finish. Local results are shown.' : ''),
      ].filter(Boolean).join(' '),
      cloudAsk,
      cloudDetail,
      transactions: analysis.transactions,
      aggregates: analysis.aggregates,
      subscriptions: analysis.subscriptions,
      anomalies: analysis.anomalies,
      insights: {
        summary: insights.summary,
        insights: insights.insights,
        inferenceSource: insights.inferenceSource,
        note: insights.note,
      },
      sortContext: sortContext(online, cloudAsk === 'declined'),
      foreignNote: null,
    });
    showResultsView();
    return { ok: true, message: null };
  } catch (error) {
    if (allowCloud) return { ok: false, message: CLOUD_SEND_ERROR_MESSAGE };
    if (signal) {
      if (!signal.aborted) uploadStage.textContent = error instanceof UserFacingError ? error.message : 'Could not analyze this statement.';
      return { ok: false, message: null };
    }
    const shown = presentError(error);
    const status = window.location.hash === '#results' ? analysisStatus : pdfStatus;
    setStatus(status, shown.message, 'error', shown.detail);
    focusElement(status);
    return { ok: false, message: shown.message };
  } finally {
    analysisProgress.replaceChildren();
    dashboard.setAttribute('aria-busy', 'false');
  }
}

function sortContext(online: boolean, declined: boolean): SortContext {
  const decision = compliance.cloudDecision(online);
  const consent = readConsent(localStorage);
  const session = readSessionConsent(sessionStorage);
  return {
    gate: online ? decision.reason : 'offline',
    preferenceNever: consent.preference === 'never',
    sessionOff: session.text === 'off',
    modelUnsupported: deviceAvailability === 'not-supported',
    declined,
  };
}

function showDashboard(view: DashboardView): void {
  lastView = view;
  renderDashboard({
    ...view,
    monthComparisonEnabled: featureFlags.monthComparisonEnabled,
    notableDeltaPercent: featureFlags.notableDeltaPercent,
  });
}

function recordAnalysis(
  analysis: Awaited<ReturnType<typeof analyzeTransactions>>,
  insights: Awaited<ReturnType<typeof createInsights>>,
  allowCloud: boolean,
): void {
  if (analysis.calls.length === 0) {
    record({
      purpose: 'categorization',
      inferenceSource: 'RULES',
      sentToCloud: false,
      report: analysis.report,
      payloadText: JSON.stringify(analysis.payload, null, 2),
      note: 'Keyword rules ran on this device. This merchant list is what a model call would receive.',
      imagePreviewUrl: null,
    });
  } else {
    for (const call of analysis.calls) {
      record({
        purpose: 'categorization',
        inferenceSource: call.inferenceSource,
        sentToCloud: call.delivery === 'sent',
        delivery: allowCloud ? call.delivery : 'local',
        report: analysis.report,
        payloadText: call.prompt,
        note: call.detail,
        imagePreviewUrl: null,
      });
    }
  }
  record({
    purpose: 'insights',
    inferenceSource: insights.callSource ?? insights.inferenceSource,
    sentToCloud: insights.sentToCloud,
    report: insights.report,
    payloadText: insights.prompt,
    delivery: allowCloud ? insights.delivery : 'local',
    note: insights.note,
    imagePreviewUrl: null,
  });
}

function record(input: Omit<CloudLogEntry, 'id' | 'at'>): void {
  cloudLog.record(input);
  renderCloudLog(cloudLog.list());
}

/** Conservative application budget. The SDK does not expose a token count for local calls. */
function fitsLocalPrompt(prompt: string): boolean {
  return new TextEncoder().encode(prompt).byteLength <= 6_000;
}

async function trackedHybrid(opening: ReturnType<typeof firebaseHybridMerchantModel>): ReturnType<typeof firebaseHybridMerchantModel> {
  const model = await opening;
  return { generateContent: (prompt, signal) => runModelAttempt(() => model.generateContent(prompt, signal)) };
}

function onlyOnDevice(model: TextModel): TextModel {
  return {
    async generateContent(prompt: string) {
      const result = await model.generateContent(prompt);
      if (formatInferenceSource(result.inferenceSource) !== 'ON_DEVICE') {
        throw new Error('The model did not return an on-device result.');
      }
      return result;
    },
  };
}

async function onDemo(): Promise<void> {
  demoButton.disabled = true;
  demoStatus.textContent = 'Running hybrid demo…';
  inferenceRow.hidden = true;
  demoResult.textContent = '';
  try {
    const result = await beforeDeadline(undefined, MODEL_CALL_MS, () => runModelAttempt(runHybridDemo));
    demoStatus.textContent = 'Hybrid demo finished.';
    inferenceTag.textContent = result.tag;
    inferenceTag.dataset.source = result.tag;
    inferenceRaw.textContent = result.inferenceSource ?? '';
    inferenceRow.hidden = false;
    demoResult.textContent = result.formatted;
  } catch (error) {
    const raw = errorMessage(error);
    setStatus(
      demoStatus,
      'The sample demo could not finish. Try again in a moment.',
      'error',
      safeTechnicalDetail(raw),
    );
  } finally {
    demoButton.disabled = false;
  }
}

function currentAccess(): AnalysisAccess {
  return resolveAnalysisAccess({
    missingFirebase: missingFirebaseEnv().length > 0,
    firebaseNotConfiguredMessage: FIREBASE_NOT_CONFIGURED_MESSAGE,
    decision: appCheckDecision(),
  });
}

function showBanner(banner: AnalysisAccess['banner']): void {
  const debug = isDebugView();
  if (banner.tone === 'ok' && !debug) {
    configStatus.hidden = true;
    configStatus.textContent = '';
    return;
  }
  configStatus.hidden = false;
  configStatus.textContent = banner.message;
  configStatus.className = banner.tone === 'ok' ? 'banner is-ok' : 'banner is-warning';
}

function isDebugView(): boolean {
  return new URLSearchParams(window.location.search).get('debug') === '1';
}

function paintDevChrome(): void {
  const debug = isDebugView();
  const eyebrow = document.querySelector('.eyebrow');
  if (eyebrow instanceof HTMLElement) {
    eyebrow.hidden = !debug;
  }
  const hybrid = document.getElementById('hybrid-demo');
  if (hybrid instanceof HTMLElement) {
    hybrid.hidden = !debug;
  }
}

function setStatus(
  element: HTMLElement,
  message: string,
  tone: 'info' | 'error',
  detail: string | null = null,
): void {
  element.replaceChildren();
  element.classList.toggle('is-error', tone === 'error');
  element.classList.toggle('is-reading', element.id === 'pdf-status' && tone === 'info' && /Reading scan/i.test(message));
  element.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  const lead = document.createElement('span');
  lead.textContent = message;
  element.append(lead);
  if (detail && detail !== message) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Details';
    const body = document.createElement('p');
    body.textContent = detail;
    details.append(summary, body);
    element.append(details);
  }
  const statement = element.id === 'pdf-status' ? element.closest('section') : null;
  if (statement) {
    statement.setAttribute('aria-busy', element.classList.contains('is-reading') ? 'true' : 'false');
  }
}

function showFailure(element: HTMLElement, error: unknown): void {
  const shown = presentError(error);
  setStatus(element, shown.message, 'error', shown.detail);
}

function presentError(error: unknown): { message: string; detail: string | null } {
  if (error instanceof UserFacingError) {
    return { message: error.message, detail: error.detail };
  }
  const raw = errorMessage(error);
  if (/https?:\/\/|AI\/fetch-error|App Check token|fetch-error/i.test(raw)) {
    return { message: CLOUD_FAILED_ALERT, detail: safeTechnicalDetail(raw) };
  }
  return { message: raw, detail: null };
}

function technicalDetails(
  analysis: Awaited<ReturnType<typeof analyzeTransactions>>,
  insights: Awaited<ReturnType<typeof createInsights>>,
): string | null {
  const parts = [
    ...analysis.calls.map((call) => call.technicalDetail),
    insights.detail,
  ].filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
  const unique = [...new Set(parts)];
  return unique.length > 0 ? unique.join('\n\n') : null;
}

function focusElement(element: HTMLElement): void {
  if (!element.hasAttribute('tabindex')) {
    element.tabIndex = -1;
  }
  element.focus();
}

function bindOffline(): void {
  const render = (): void => {
    const online = isBrowserOnline();
    offlineStatus.hidden = online;
    offlineStatus.textContent = online
      ? ''
      : 'Offline. Text statements still parse, categorize, and summarize on this device. Cloud calls are paused.';
    offlineStatus.className = 'banner is-offline';
  };
  window.addEventListener('online', render);
  window.addEventListener('offline', render);
  render();
}

function renderPages(pages: string[][]): void {
  pdfLines.replaceChildren();
  pages.forEach((lines, index) => {
    const section = document.createElement('section');
    section.className = 'page';
    const heading = document.createElement('h3');
    heading.textContent = `Page ${index + 1}`;
    const list = document.createElement('ol');
    const rendered = lines.length > 0 ? lines : ['(no text)'];
    for (const line of rendered) {
      const item = document.createElement('li');
      item.dir = 'auto';
      item.textContent = line;
      list.append(item);
    }
    section.append(heading, list);
    pdfLines.append(section);
  });
}

function isPdf(file: File): boolean {
  return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unexpected error';
}

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing #${id}`);
  }
  return element;
}

function requireButton(id: string): HTMLButtonElement {
  const element = requireElement(id);
  if (!(element instanceof HTMLButtonElement)) {
    throw new Error(`#${id} is not a button`);
  }
  return element;
}

function requireInput(id: string): HTMLInputElement {
  const element = requireElement(id);
  if (!(element instanceof HTMLInputElement)) {
    throw new Error(`#${id} is not an input`);
  }
  return element;
}

function requireSelect(id: string): HTMLSelectElement {
  const element = requireElement(id);
  if (!(element instanceof HTMLSelectElement)) {
    throw new Error(`#${id} is not a select`);
  }
  return element;
}
