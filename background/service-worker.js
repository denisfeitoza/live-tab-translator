const OFFSCREEN_URL = chrome.runtime.getURL('offscreen/offscreen.html');
const KEEPALIVE_ALARM = 'ltt-keepalive';
const KEEPALIVE_PORT = 'ltt-keepalive-port';

// ── Constantes de qualidade ──
const MAX_QUEUE = 60;                     // ~5min em chunks de 5s
const TRANSLATION_CONTEXT_SIZE = 4;       // últimas N frases passadas como contexto
const WHISPER_PROMPT_TAIL_CHARS = 200;    // texto enviado em "prompt" do Whisper
const RETRY_BASE_MS = 800;                // backoff inicial
const RETRY_MAX_ATTEMPTS = 3;
const OFFSCREEN_RESTART_LIMIT = 2;        // tentativas auto de restart
const PT_DETECTED_CODES = new Set(['pt', 'por', 'portuguese']);

// ── Padrões comuns de alucinação do Whisper em silêncio/ruído ──
// Mantém estritamente a lista para evitar false-positives.
const HALLUCINATION_PATTERNS = [
  /^thanks?\s+(for|you)\b.*watching/i,
  /^thank\s+you\s+for\s+watching/i,
  /^(please\s+)?(like|subscribe)\b.*(channel|video|subscribe)/i,
  /^subscribe\s+to\s+(my|our|the)\s+channel/i,
  /^don'?t\s+forget\s+to\s+(like|subscribe)/i,
  /^see\s+you\s+(in\s+)?(the\s+)?next\s+video/i,
  /^bye[.!]?$/i,
  /^you[.!]?$/i,
  /^thanks?[.!]?$/i,
  /^thank\s+you[.!]?$/i,
  /^(♪|🎵|♫)/,
  /^\[\s*(music|silence|inaudible|applause|laughter|noise)\s*\]/i,
  /^\(\s*(music|silence|inaudible|applause|laughter|noise)\s*\)/i,
  /^[\.\,\!\?\-\s]+$/
];

let isCapturing = false;
let currentTabId = null;
let isProcessing = false;
const chunkQueue = [];                    // { id, audioBase64, attempt, hadVoice, prevTextHint }
let keepalivePort = null;
let offscreenRestartAttempts = 0;
const lastDroppedNotifyAt = { ts: 0 };

// Contexto de tradução em memória por aba (sobrevive enquanto SW está vivo)
const translationContext = new Map();     // tabId → string[]

// ── Estado rico para a UI ──
let lastTranscriptionAt = null;           // ms epoch da última transcrição finalizada
let lastDetectedLanguage = null;          // código de idioma detectado mais recente
let silenceFlag = false;                  // último chunk foi silêncio?
let lastRmsLevel = 0;                     // RMS recente (0..1)
const STATUS_BROADCAST_THROTTLE = 800;
let lastStatusBroadcastAt = 0;

// Recuperar estado caso o Service Worker tenha sido suspenso
chrome.storage.local.get(['isCapturing', 'currentTabId'], async (res) => {
  isCapturing = !!res.isCapturing;
  currentTabId = res.currentTabId || null;

  if (isCapturing) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [OFFSCREEN_URL]
    });
    if (contexts.length === 0) {
      // Offscreen morreu → tenta restart automático preservando estado.
      const recovered = await tryAutoRestart('offscreen-dead-on-wake');
      if (!recovered) {
        try {
          await ensureOffscreenDocument();
          chrome.runtime.sendMessage({ target: 'offscreen', action: 'recover-orphan-audio' });
        } catch (_) { /* ignore */ }
        await stopCapture({ silent: true });
        notifyPopup({
          action: 'error',
          severity: 'warn',
          message: 'A captura foi interrompida pelo navegador. Reinicie. Áudios pendentes foram recuperados se havia.'
        });
      }
    } else {
      setupKeepalive();
    }
  }
});

// ── Keepalive ──
function setupKeepalive() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.42 });
}

function teardownKeepalive() {
  chrome.alarms.clear(KEEPALIVE_ALARM).catch(() => {});
  if (keepalivePort) {
    try { keepalivePort.disconnect(); } catch (_) { /* ignore */ }
    keepalivePort = null;
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (isCapturing && !keepalivePort) {
    chrome.runtime.sendMessage({ target: 'offscreen', action: 'open-keepalive' }).catch(() => {});
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== KEEPALIVE_PORT) return;
  keepalivePort = port;
  port.onDisconnect.addListener(() => {
    if (keepalivePort === port) keepalivePort = null;
  });
});

// ── Atalhos de teclado ──
chrome.commands?.onCommand.addListener(async (command) => {
  try {
    switch (command) {
      case 'toggle-capture': {
        if (isCapturing) {
          await stopCapture();
        } else {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (tab?.id != null) await startCapture(tab.id);
        }
        break;
      }
      case 'toggle-widget': {
        if (!currentTabId) return;
        const data = await chrome.storage.local.get(['widgetVisible']);
        const next = !data.widgetVisible;
        await chrome.storage.local.set({ widgetVisible: next });
        const display = await chrome.storage.local.get(['showOriginal']);
        broadcastToOverlays({
          action: 'toggle-widget',
          visible: next,
          showOriginal: display.showOriginal !== false
        });
        // Ao reexibir, a aba ativa pode ainda não ter o widget injetado.
        if (next) {
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (active?.id != null) await ensureOverlayInTab(active.id);
        }
        break;
      }
      case 'toggle-captions': {
        if (!currentTabId) return;
        broadcastToOverlays({ action: 'toggle-captions' });
        break;
      }
      case 'toggle-clickthrough': {
        if (!currentTabId) return;
        broadcastToOverlays({ action: 'toggle-clickthrough' });
        break;
      }
      case 'focus-quick-reply': {
        if (!currentTabId) return;
        // Garante que o widget esteja visível antes de focar
        const data = await chrome.storage.local.get(['widgetVisible', 'showOriginal']);
        if (data.widgetVisible === false) {
          await chrome.storage.local.set({ widgetVisible: true });
          broadcastToOverlays({
            action: 'toggle-widget',
            visible: true,
            showOriginal: data.showOriginal !== false
          });
        }
        // Só a aba ativa deve receber o foco do quick reply.
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (active?.id != null) {
          await ensureOverlayInTab(active.id);
          notifyContentScript(active.id, { action: 'focus-quick-reply' });
        }
        break;
      }
    }
  } catch (e) {
    console.warn('command handler failed:', e?.message);
  }
});

async function fetchWithTimeout(url, options, timeoutMs = 15000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(id);
    return response;
  } catch (err) {
    clearTimeout(id);
    if (err.name === 'AbortError') {
      const e = new Error('Timeout: requisição demorou muito.');
      e.code = 'timeout';
      e.transient = true;
      throw e;
    }
    err.transient = isTransientNetworkError(err);
    throw err;
  }
}

function isTransientNetworkError(err) {
  const m = String(err?.message || '').toLowerCase();
  return m.includes('network') || m.includes('failed to fetch') || m.includes('timeout') || m.includes('aborted');
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [OFFSCREEN_URL]
  });

  if (contexts.length > 0) return;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA'],
    justification: 'Captura de áudio da aba para transcrição em tempo real'
  });
}

async function startCapture(tabId) {
  if (isCapturing) {
    await stopCapture();
  }

  await ensureOffscreenDocument();
  await injectContentScript(tabId);

  const settings = await chrome.storage.local.get([
    'chunkDuration', 'saveOriginalAudio', 'audioSegmentMinutes'
  ]);

  const streamId = await new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(id);
    });
  });

  const segmentMinutes = clampSegmentMinutes(settings.audioSegmentMinutes);

  chrome.runtime.sendMessage({
    target: 'offscreen',
    action: 'start-capture',
    streamId,
    chunkDuration: settings.chunkDuration || 5,
    saveOriginalAudio: settings.saveOriginalAudio !== false,
    segmentMs: segmentMinutes * 60 * 1000
  });

  isCapturing = true;
  currentTabId = tabId;
  offscreenRestartAttempts = 0;
  const captureStartTime = Date.now();
  await chrome.storage.local.set({
    isCapturing: true,
    currentTabId: tabId,
    captureStartTime,
    audioSegmentMinutes: segmentMinutes
  });
  setupKeepalive();

  const overlaySettings = await chrome.storage.local.get(['showOverlay', 'showOriginal']);
  const shouldShowOverlay = overlaySettings.showOverlay !== false;

  await chrome.storage.local.set({ widgetVisible: shouldShowOverlay });
  notifyPopup({ action: 'status-update', status: 'capturing' });
  if (shouldShowOverlay) {
    overlayTabs.add(tabId);
    notifyContentScript(tabId, {
      action: 'show-overlay',
      showOriginal: overlaySettings.showOriginal !== false,
      captureStartTime,
      segmentMinutes
    });
  }
}

const ALLOWED_SEGMENT_MINUTES = [1, 3, 5, 10, 20];
function clampSegmentMinutes(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 3;
  if (ALLOWED_SEGMENT_MINUTES.includes(n)) return n;
  return ALLOWED_SEGMENT_MINUTES.reduce(
    (best, m) => (Math.abs(m - n) < Math.abs(best - n) ? m : best),
    3
  );
}

async function injectContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/overlay.js']
    });
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['content/overlay.css']
    });
    return true;
  } catch (e) {
    // Páginas restritas (chrome://, web store, visualizador de PDF) recusam
    // injeção — nessas o widget não tem como aparecer.
    console.warn('Content script injection skipped:', e.message);
    return false;
  }
}

// ── Espelho do overlay nas demais abas ──
// O widget é content script: só existe dentro da aba onde foi injetado, por
// isso sumia ao trocar de aba. Agora ele é injetado sob demanda na aba que
// ficar ativa, e os eventos passam a ser transmitidos para todas as abas
// espelhadas. Ele continua dentro da página — não flutua sobre outros apps.
const overlayTabs = new Set();

async function ensureOverlayInTab(tabId) {
  if (tabId == null || !isCapturing) return;

  const settings = await chrome.storage.local.get([
    'widgetVisible', 'showOriginal', 'audioSegmentMinutes', 'captureStartTime'
  ]);
  if (settings.widgetVisible === false) return;

  const injected = await injectContentScript(tabId);
  if (!injected) {
    overlayTabs.delete(tabId);
    return;
  }
  overlayTabs.add(tabId);

  notifyContentScript(tabId, {
    action: 'show-overlay',
    showOriginal: settings.showOriginal !== false,
    captureStartTime: settings.captureStartTime ?? null,
    segmentMinutes: clampSegmentMinutes(settings.audioSegmentMinutes)
  });
}

function broadcastToOverlays(message) {
  for (const tabId of overlayTabs) notifyContentScript(tabId, message);
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (!isCapturing) return;
  ensureOverlayInTab(tabId).catch((e) =>
    console.warn('Espelho do overlay falhou:', e?.message)
  );
});

async function stopCapture(opts = {}) {
  chrome.runtime.sendMessage({
    target: 'offscreen',
    action: 'stop-capture'
  });

  broadcastToOverlays({ action: 'hide-overlay' });
  overlayTabs.clear();

  isCapturing = false;
  const tabIdSnapshot = currentTabId;
  currentTabId = null;
  chunkQueue.length = 0;
  isProcessing = false;
  offscreenRestartAttempts = 0;
  if (tabIdSnapshot != null) translationContext.delete(tabIdSnapshot);

  await chrome.storage.local.set({
    isCapturing: false,
    currentTabId: null,
    captureStartTime: null
  });
  teardownKeepalive();

  if (!opts.silent) {
    notifyPopup({ action: 'status-update', status: 'idle' });
  }
}

async function tryAutoRestart(reason) {
  if (offscreenRestartAttempts >= OFFSCREEN_RESTART_LIMIT) return false;
  offscreenRestartAttempts += 1;
  const tabId = currentTabId;
  if (tabId == null) return false;

  console.warn(`[LTT] auto-restart (motivo=${reason}, tentativa=${offscreenRestartAttempts})`);
  try {
    isCapturing = false;
    currentTabId = null;
    await startCapture(tabId);
    notifyPopup({
      action: 'error',
      severity: 'info',
      message: `Captura reiniciada automaticamente (${reason}).`
    });
    return true;
  } catch (e) {
    console.error('Auto-restart falhou:', e);
    return false;
  }
}

// Aba recarregou → reinjeta overlay; se a captura parou, tenta restart
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!isCapturing) return;
  // Navegar destrói o content script — reinjeta na aba capturada e em qualquer
  // aba onde o widget esteja espelhado.
  if (tabId !== currentTabId && !overlayTabs.has(tabId)) return;
  if (changeInfo.status !== 'complete') return;

  try {
    setTimeout(() => {
      ensureOverlayInTab(tabId).catch(() => {});
    }, 250);
  } catch (e) {
    console.warn('Re-inject após navegação falhou:', e?.message);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  overlayTabs.delete(tabId);
  if (isCapturing && tabId === currentTabId) {
    stopCapture().catch(() => {});
  }
});

function notifyPopup(message) {
  chrome.runtime.sendMessage({ target: 'popup', ...message }).catch(() => {});
}

function notifyContentScript(tabId, message) {
  if (tabId == null) return;
  chrome.tabs.sendMessage(tabId, message).catch(() => {});
}

async function enqueueChunk(payload) {
  let tabId = currentTabId;
  let capturing = isCapturing;

  if (!tabId || !capturing) {
    const res = await chrome.storage.local.get(['isCapturing', 'currentTabId']);
    tabId = res.currentTabId ?? null;
    capturing = !!res.isCapturing;
    currentTabId = tabId;
    isCapturing = capturing;
  }

  if (!capturing || !tabId) return;

  if (typeof payload.rms === 'number') lastRmsLevel = payload.rms;
  silenceFlag = payload.hadVoice === false;

  // Drop silêncio reportado pelo offscreen
  if (payload.hadVoice === false) {
    broadcastStatus();
    return;
  }

  if (chunkQueue.length >= MAX_QUEUE) {
    chunkQueue.shift();
    notifyDroppedChunks();
  }

  chunkQueue.push({
    audioBase64: payload.audioBase64,
    attempt: 0,
    detectedLanguage: payload.detectedLanguage || null
  });
  broadcastStatus();
  processQueue();
}

function broadcastStatus(extra = {}) {
  const now = Date.now();
  if (!extra.force && now - lastStatusBroadcastAt < STATUS_BROADCAST_THROTTLE) return;
  lastStatusBroadcastAt = now;
  const payload = {
    target: 'popup',
    action: 'rich-status',
    isCapturing,
    queueLength: chunkQueue.length,
    isProcessing,
    silence: silenceFlag,
    rms: lastRmsLevel,
    lastTranscriptionAt,
    lastDetectedLanguage,
    ...extra
  };
  chrome.runtime.sendMessage(payload).catch(() => {});
  broadcastToOverlays({ ...payload, target: 'overlay' });
}

// Stream de níveis de áudio em alta frequência (vindo do offscreen)
function broadcastAudioLevel(rms) {
  lastRmsLevel = rms;
  broadcastToOverlays({ action: 'audio-level', rms });
  // Para popup só mandar se aberto: usa sendMessage que não erra
  chrome.runtime.sendMessage({ target: 'popup', action: 'audio-level', rms }).catch(() => {});
}

function notifyDroppedChunks() {
  const now = Date.now();
  if (now - lastDroppedNotifyAt.ts < 30_000) return;
  lastDroppedNotifyAt.ts = now;
  notifyPopup({
    action: 'error',
    severity: 'warn',
    message: 'Fila cheia: chunks antigos descartados (API lenta?). Considere chunk maior.'
  });
}

async function processQueue() {
  if (isProcessing || chunkQueue.length === 0) return;
  isProcessing = true;

  const item = chunkQueue.shift();

  try {
    await transcribeAndTranslate(item);
  } catch (e) {
    handleProcessingError(item, e);
  } finally {
    isProcessing = false;
    if (chunkQueue.length > 0) {
      queueMicrotask(processQueue);
    }
  }
}

function handleProcessingError(item, error) {
  const code = error?.code;
  const transient = error?.transient || code === 'timeout' || code === 'rate-limit' || code === 'server-error';
  const retriable = transient && item.attempt < RETRY_MAX_ATTEMPTS;

  if (retriable) {
    const delay = RETRY_BASE_MS * Math.pow(2, item.attempt);
    item.attempt += 1;
    setTimeout(() => {
      // Reenfileira na FRENTE para preservar ordem (ou no fim se preferir velocidade)
      chunkQueue.unshift(item);
      processQueue();
    }, delay);
    notifyPopup({
      action: 'error',
      severity: 'info',
      message: `Tentando novamente (${item.attempt}/${RETRY_MAX_ATTEMPTS})…`
    });
    return;
  }

  console.error('Chunk descartado após erros:', error);
  notifyPopup({
    action: 'error',
    severity: code === 'auth' ? 'error' : 'warn',
    message: humanizeError(error)
  });
}

function humanizeError(err) {
  if (!err) return 'Erro desconhecido';
  if (err.code === 'auth') return 'Chave API inválida ou expirada. Atualize nas configurações.';
  if (err.code === 'rate-limit') return 'Limite de requisições atingido. Aguarde alguns segundos.';
  if (err.code === 'quota') return 'Cota da API esgotada.';
  if (err.code === 'timeout') return 'Timeout na API. Tentaremos de novo.';
  if (err.code === 'server-error') return 'Erro temporário do provedor. Retentando…';
  return err.message || String(err);
}

async function getEffectiveSettings() {
  const local = await chrome.storage.local.get([
    'groqApiKey', 'openaiApiKey', 'transcriptionProvider',
    'sourceLanguage', 'translationProvider', 'keysSessionOnly',
    'meetingContext'
  ]);
  if (local.keysSessionOnly) {
    const sess = await chrome.storage.session.get(['groqApiKey', 'openaiApiKey']);
    return {
      ...local,
      groqApiKey: (sess.groqApiKey || '').trim(),
      openaiApiKey: (sess.openaiApiKey || '').trim()
    };
  }
  return {
    ...local,
    groqApiKey: (local.groqApiKey || '').trim(),
    openaiApiKey: (local.openaiApiKey || '').trim()
  };
}

function getContextForTab(tabId) {
  if (tabId == null) return [];
  return translationContext.get(tabId) || [];
}

function pushContextForTab(tabId, original) {
  if (tabId == null) return;
  const arr = translationContext.get(tabId) || [];
  arr.push(original);
  while (arr.length > TRANSLATION_CONTEXT_SIZE) arr.shift();
  translationContext.set(tabId, arr);
}

function whisperPromptFromContext(ctx) {
  if (!ctx || ctx.length === 0) return '';
  const joined = ctx.join(' ');
  if (joined.length <= WHISPER_PROMPT_TAIL_CHARS) return joined;
  return joined.slice(joined.length - WHISPER_PROMPT_TAIL_CHARS);
}

async function transcribeAndTranslate(item) {
  const settings = await getEffectiveSettings();
  const tabIdSnapshot = currentTabId;

  const transcriptionProvider = settings.transcriptionProvider || 'groq';
  const transcriptionKey = transcriptionProvider === 'groq'
    ? settings.groqApiKey
    : settings.openaiApiKey;

  if (!transcriptionKey) {
    const name = transcriptionProvider === 'groq' ? 'Groq' : 'OpenAI';
    const err = new Error(`Chave API ${name} não configurada (transcrição)`);
    err.code = 'auth';
    throw err;
  }

  const translationProvider = settings.translationProvider || 'groq';
  const translationKey = getTranslationKey(translationProvider, settings);

  if (!translationKey && translationProvider !== 'free') {
    const name = translationProvider === 'groq' ? 'Groq' : 'OpenAI';
    const err = new Error(`Chave API ${name} não configurada (tradução)`);
    err.code = 'auth';
    throw err;
  }

  const audioBlob = base64ToBlob(item.audioBase64, 'audio/webm');
  const language = settings.sourceLanguage || 'auto';
  const ctx = getContextForTab(tabIdSnapshot);
  const whisperPrompt = whisperPromptFromContext(ctx);

  notifyPopup({ action: 'status-update', status: 'transcribing' });

  const whisperResult = transcriptionProvider === 'groq'
    ? await callGroqWhisper(transcriptionKey, audioBlob, language, whisperPrompt)
    : await callOpenAIWhisper(transcriptionKey, audioBlob, language, whisperPrompt);

  let transcription = cleanTranscription(whisperResult.text);
  const detectedLang = (whisperResult.language || item.detectedLanguage || '').toLowerCase();

  if (!transcription) {
    notifyPopup({ action: 'status-update', status: 'capturing' });
    return;
  }
  if (isHallucination(transcription)) {
    notifyPopup({ action: 'status-update', status: 'capturing' });
    return;
  }
  // Dedup com a última frase de contexto
  if (ctx.length > 0 && normalizeForDedup(ctx[ctx.length - 1]) === normalizeForDedup(transcription)) {
    notifyPopup({ action: 'status-update', status: 'capturing' });
    return;
  }

  notifyPopup({ action: 'status-update', status: 'translating' });

  let translation;
  // Se a fala já está em PT, não traduz (evita LLM "traduzindo PT→PT" e
  // alucinações quando Whisper auto detecta PT no meio de inglês).
  if (PT_DETECTED_CODES.has(detectedLang) || looksLikePortuguese(transcription)) {
    translation = transcription;
  } else {
    translation = await translateText(transcription, translationProvider, settings, ctx);
  }

  pushContextForTab(tabIdSnapshot, transcription);

  const result = {
    id: cryptoId(),
    original: transcription,
    translated: translation,
    timestamp: new Date().toLocaleTimeString('pt-BR'),
    timestampMs: Date.now(),
    detectedLanguage: detectedLang || null,
    starred: false
  };

  await saveTranscription(result, tabIdSnapshot);

  lastTranscriptionAt = result.timestampMs;
  lastDetectedLanguage = result.detectedLanguage;

  notifyPopup({ action: 'transcription-result', tabId: tabIdSnapshot, ...result });
  notifyPopup({ action: 'status-update', status: 'capturing' });
  broadcastStatus({ force: true });

  broadcastToOverlays({ action: 'transcription-result', ...result });
}

function cryptoId() {
  try {
    return crypto.randomUUID();
  } catch {
    return `id-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

function normalizeForDedup(s) {
  return String(s).toLowerCase().replace(/[\s\.\,\!\?]/g, '').slice(0, 80);
}

function isHallucination(text) {
  const t = text.trim();
  if (t.length < 2) return true;
  return HALLUCINATION_PATTERNS.some((re) => re.test(t));
}

// Heurística leve para flagrar PT (acentos + palavras comuns).
function looksLikePortuguese(text) {
  const t = ' ' + text.toLowerCase() + ' ';
  if (/[ãõçáéíóúâêôà]/.test(t)) return true;
  let hits = 0;
  const cues = [' que ', ' não ', ' nao ', ' você ', ' voce ', ' obrigado ', ' obrigada ', ' isso ', ' tudo bem ', ' pra ', ' né '];
  for (const c of cues) if (t.includes(c)) hits++;
  return hits >= 2;
}

async function saveTranscription(result, tabId) {
  if (tabId == null) return;

  const key = `transcriptions_${tabId}`;
  const data = await chrome.storage.local.get([key]);
  const list = data[key] || [];

  const last = list[list.length - 1];
  if (last && last.original === result.original && last.translated === result.translated) {
    return;
  }

  list.push(result);
  const HISTORY_CAP = 1000;
  if (list.length > HISTORY_CAP) list.splice(0, list.length - HISTORY_CAP);
  await chrome.storage.local.set({ [key]: list });
}

function getTranslationKey(provider, settings) {
  if (provider === 'groq') return settings.groqApiKey;
  if (provider === 'openai') return settings.openaiApiKey;
  return null;
}

function cleanTranscription(text) {
  if (!text) return '';
  text = String(text).replace(/^["'\s]+|["'\s]+$/g, '').trim();
  if (text === '' || text === '.' || text === '...' || /^\[.*\]$/.test(text)) return '';
  return text;
}

// ── Erros HTTP categorizados ──
async function readError(response, providerLabel) {
  let msg = response.statusText || 'erro';
  try {
    const data = await response.json();
    msg = data?.error?.message || data?.message || msg;
  } catch (_) { /* ignore */ }
  const err = new Error(`${providerLabel}: ${msg}`);
  if (response.status === 401 || response.status === 403) err.code = 'auth';
  else if (response.status === 429) { err.code = 'rate-limit'; err.transient = true; }
  else if (response.status >= 500) { err.code = 'server-error'; err.transient = true; }
  else if (response.status === 402) err.code = 'quota';
  else err.code = `http-${response.status}`;
  return err;
}

// ── Whisper ──

async function callGroqWhisper(apiKey, audioBlob, language, prompt) {
  const formData = new FormData();
  formData.append('file', audioBlob, 'audio.webm');
  formData.append('model', 'whisper-large-v3-turbo');
  formData.append('response_format', 'verbose_json');
  formData.append('temperature', '0');
  if (language !== 'auto') formData.append('language', language);
  if (prompt) formData.append('prompt', prompt);

  const response = await fetchWithTimeout('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}` },
    body: formData
  }, 20000);

  if (!response.ok) throw await readError(response, 'Groq Whisper');

  const data = await response.json();
  return { text: data.text || '', language: data.language || '' };
}

async function callOpenAIWhisper(apiKey, audioBlob, language, prompt) {
  const formData = new FormData();
  formData.append('file', audioBlob, 'audio.webm');
  formData.append('model', 'whisper-1');
  formData.append('response_format', 'verbose_json');
  if (language !== 'auto') formData.append('language', language);
  if (prompt) formData.append('prompt', prompt);

  const response = await fetchWithTimeout('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}` },
    body: formData
  }, 20000);

  if (!response.ok) throw await readError(response, 'OpenAI Whisper');

  const data = await response.json();
  return { text: data.text || '', language: data.language || '' };
}

// ── Tradução com contexto ──
async function translateText(text, provider, settings, ctx = []) {
  if (provider === 'free') {
    return translateFree(text, settings.sourceLanguage || 'en');
  }
  const meetingContext = (settings.meetingContext || '').trim();
  const ctxBlock = ctx.length > 0
    ? `Contexto recente da conversa:\n- ${ctx.join('\n- ')}\n\n`
    : '';
  const meetingBlock = meetingContext
    ? `Contexto/glossário da reunião (use para resolver pronomes, jargões e nomes próprios):\n${meetingContext}\n\n`
    : '';

  const systemPrompt = (
    'Você é um intérprete profissional de reuniões de negócios. ' +
    'Traduza para português brasileiro o ÚLTIMO trecho fornecido, considerando o contexto. ' +
    'NÃO repita frases anteriores. NÃO invente conteúdo. ' +
    'Se o trecho for ambíguo ou parcial, traduza literalmente. ' +
    'Mantenha tom natural de fala. Retorne APENAS a tradução, sem aspas nem comentários.'
  );
  const userPrompt = `${meetingBlock}${ctxBlock}Trecho a traduzir:\n${text}`;

  if (provider === 'groq') {
    return translateGroq(settings.groqApiKey, systemPrompt, userPrompt);
  }
  return translateOpenAI(settings.openaiApiKey, systemPrompt, userPrompt);
}

async function translateGroq(apiKey, systemPrompt, userPrompt) {
  const response = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'llama-3.3-70b-versatile',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.2,
      max_tokens: 1000
    })
  }, 15000);

  if (!response.ok) throw await readError(response, 'Groq LLM');

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content;
  if (!content || typeof content !== 'string') {
    const e = new Error('Groq LLM: resposta vazia');
    e.code = 'server-error'; e.transient = true;
    throw e;
  }
  return content.trim();
}

async function translateOpenAI(apiKey, systemPrompt, userPrompt) {
  const response = await fetchWithTimeout('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.2,
      max_tokens: 1000
    })
  }, 15000);

  if (!response.ok) throw await readError(response, 'GPT API');

  const data = await response.json();
  const content = data.choices?.[0]?.message?.content;
  if (!content || typeof content !== 'string') {
    const e = new Error('GPT API: resposta vazia');
    e.code = 'server-error'; e.transient = true;
    throw e;
  }
  return content.trim();
}

async function translateFree(text, sourceLanguage) {
  const langMap = { auto: 'en', en: 'en', ar: 'ar', ur: 'ur', es: 'es', fr: 'fr', de: 'de', zh: 'zh', ja: 'ja', ko: 'ko', ru: 'ru', hi: 'hi', tr: 'tr' };
  const srcLang = langMap[sourceLanguage] || 'en';
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${srcLang}|pt-br`;

  const response = await fetchWithTimeout(url, {}, 10000);
  if (!response.ok) {
    const e = new Error('Erro no serviço de tradução gratuito');
    if (response.status === 429) { e.code = 'rate-limit'; e.transient = true; }
    else if (response.status >= 500) { e.code = 'server-error'; e.transient = true; }
    throw e;
  }

  const data = await response.json();
  if (data.responseStatus === 200) {
    return data.responseData.translatedText;
  }
  throw new Error('Tradução gratuita falhou');
}

// ── Quick reply: PT → idioma da reunião ──
async function quickTranslate({ text, targetLanguage }) {
  const settings = await getEffectiveSettings();
  const provider = settings.translationProvider || 'groq';
  const target = (targetLanguage || settings.sourceLanguage || 'en').toLowerCase();
  if (!text || !text.trim()) {
    const e = new Error('Texto vazio');
    e.code = 'bad-input';
    throw e;
  }

  const langName = LANG_NAME[target] || target;
  const systemPrompt = (
    `Você é um intérprete profissional. Traduza do português brasileiro para ${langName}. ` +
    'Mantenha tom natural de conversa em reunião profissional. ' +
    'Retorne APENAS a tradução, sem aspas nem comentários.'
  );
  const userPrompt = text.trim();

  if (provider === 'free') {
    // Fallback simples via mymemory
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(userPrompt)}&langpair=pt-br|${target}`;
    const response = await fetchWithTimeout(url, {}, 10000);
    if (!response.ok) throw new Error('Erro na tradução gratuita');
    const data = await response.json();
    if (data.responseStatus === 200) return data.responseData.translatedText;
    throw new Error('Tradução gratuita falhou');
  }

  const apiKey = provider === 'groq' ? settings.groqApiKey : settings.openaiApiKey;
  if (!apiKey) {
    const e = new Error(`Chave API ${provider === 'groq' ? 'Groq' : 'OpenAI'} ausente`);
    e.code = 'auth';
    throw e;
  }

  if (provider === 'groq') {
    return translateGroq(apiKey, systemPrompt, userPrompt);
  }
  return translateOpenAI(apiKey, systemPrompt, userPrompt);
}

const LANG_NAME = {
  en: 'inglês', ar: 'árabe', ur: 'urdu', es: 'espanhol', fr: 'francês',
  de: 'alemão', zh: 'chinês mandarim', ja: 'japonês', ko: 'coreano',
  ru: 'russo', hi: 'hindi', tr: 'turco', auto: 'inglês'
};

// ── Resumo da reunião ──
async function summarizeMeeting({ tabId, mode = 'full' }) {
  const settings = await getEffectiveSettings();
  const provider = settings.translationProvider || 'groq';
  if (provider === 'free') {
    const e = new Error('Resumo precisa de Groq ou OpenAI (LLM). Mude o provedor de tradução.');
    e.code = 'auth';
    throw e;
  }
  const apiKey = provider === 'groq' ? settings.groqApiKey : settings.openaiApiKey;
  if (!apiKey) {
    const e = new Error(`Chave API ${provider === 'groq' ? 'Groq' : 'OpenAI'} ausente`);
    e.code = 'auth';
    throw e;
  }

  const targetTab = tabId || currentTabId;
  if (targetTab == null) {
    const e = new Error('Sem aba alvo para resumir');
    e.code = 'bad-input';
    throw e;
  }
  const data = await chrome.storage.local.get([`transcriptions_${targetTab}`]);
  const list = data[`transcriptions_${targetTab}`] || [];
  if (list.length === 0) {
    const e = new Error('Não há transcrições para resumir');
    e.code = 'bad-input';
    throw e;
  }

  // Para reuniões muito longas, pega últimos N (limita tokens)
  const MAX_LINES = mode === 'short' ? 60 : 220;
  const slice = list.slice(-MAX_LINES);
  const meetingContext = (settings.meetingContext || '').trim();
  const transcript = slice
    .map((d) => `[${d.timestamp || ''}] ${d.translated || d.original || ''}`)
    .join('\n');

  const systemPrompt = (
    'Você é um assistente sênior em reuniões de negócios. ' +
    'Receberá a transcrição PARCIAL e ordenada de uma reunião. ' +
    'Produza um resumo executivo em PT-BR estruturado com: ' +
    '1) Tópicos principais (bullets). ' +
    '2) Decisões tomadas. ' +
    '3) Pendências/Action items (com responsável quando deduzível). ' +
    '4) Datas/Números mencionados. ' +
    '5) Riscos ou pontos sensíveis. ' +
    'NÃO invente. Se algo é ambíguo, marque [ambíguo]. ' +
    'Sem cumprimentos, sem repetir a transcrição, foco em valor.'
  );
  const userPrompt =
    (meetingContext ? `Contexto/glossário da reunião:\n${meetingContext}\n\n` : '') +
    `Transcrição (últimas ${slice.length} falas):\n${transcript}`;

  const summary = provider === 'groq'
    ? await translateGroq(apiKey, systemPrompt, userPrompt)
    : await translateOpenAI(apiKey, systemPrompt, userPrompt);

  return { summary, lines: slice.length };
}

async function toggleStar(tabId, id, starred) {
  if (tabId == null) throw new Error('Sem aba');
  const key = `transcriptions_${tabId}`;
  const data = await chrome.storage.local.get([key]);
  const list = data[key] || [];
  let changed = false;
  for (const item of list) {
    if (item.id === id || (`${item.timestampMs}` === `${id}`)) {
      item.starred = !!starred;
      changed = true;
      break;
    }
  }
  if (changed) await chrome.storage.local.set({ [key]: list });
}

async function restoreTranscriptions(tabId, items) {
  if (tabId == null) return;
  const key = `transcriptions_${tabId}`;
  await chrome.storage.local.set({ [key]: items });
}

function base64ToBlob(base64, mimeType) {
  const byteChars = atob(base64);
  const byteArrays = [];
  for (let offset = 0; offset < byteChars.length; offset += 512) {
    const slice = byteChars.slice(offset, offset + 512);
    const byteNumbers = new Array(slice.length);
    for (let i = 0; i < slice.length; i++) {
      byteNumbers[i] = slice.charCodeAt(i);
    }
    byteArrays.push(new Uint8Array(byteNumbers));
  }
  return new Blob(byteArrays, { type: mimeType });
}

// ── Downloads confirmados ──
// Registrado no topo do módulo: um listener criado dentro de função async não
// sobrevive à suspensão do Service Worker nem o acorda para o evento.
const pendingDownloads = new Map();       // downloadId → { resolve, reject }
const DOWNLOAD_CONFIRM_TIMEOUT_MS = 120000;

function settleDownload(id, error) {
  const entry = pendingDownloads.get(id);
  if (!entry) return;
  pendingDownloads.delete(id);
  if (error) entry.reject(error);
  else entry.resolve();
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!pendingDownloads.has(delta.id)) return;
  if (delta.error?.current) {
    settleDownload(delta.id, new Error(delta.error.current));
    return;
  }
  const state = delta.state?.current;
  if (state === 'complete') settleDownload(delta.id);
  else if (state === 'interrupted') settleDownload(delta.id, new Error('download interrompido'));
});

async function waitForDownloadComplete(downloadId) {
  // O download pode ter terminado antes de registrarmos o waiter.
  const [item] = await chrome.downloads.search({ id: downloadId });
  if (item?.state === 'complete') return;
  if (item?.state === 'interrupted') {
    throw new Error(item.error || 'download interrompido');
  }

  await new Promise((resolve, reject) => {
    pendingDownloads.set(downloadId, { resolve, reject });
    setTimeout(() => {
      settleDownload(downloadId, new Error('timeout aguardando o download concluir'));
    }, DOWNLOAD_CONFIRM_TIMEOUT_MS);
  });
}

// O blob URL é criado no offscreen (contexto DOM) — o Service Worker não tem
// URL.createObjectURL, e ArrayBuffer não sobrevive ao sendMessage (vira {}).
// Aqui só chega a string da URL, que é JSON-safe.
async function saveFullSessionAudio(message) {
  const url = message.blobUrl;
  if (!url || typeof url !== 'string') {
    throw new Error('segmento sem blobUrl');
  }

  const base =
    message.filenameBase ||
    new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const part =
    message.partIndex != null
      ? `-part${String(message.partIndex).padStart(2, '0')}`
      : '';

  const downloadId = await chrome.downloads.download({
    url,
    filename: `live-tab-translator-audio-${base}${part}.webm`,
    saveAs: false
  });

  // Só resolve quando o arquivo existe em disco. O offscreen usa essa
  // confirmação para apagar a cópia do IndexedDB — nunca antes.
  await waitForDownloadComplete(downloadId);
  return downloadId;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === 'service-worker' || !message.target) {
    switch (message.action) {
      case 'start-capture':
        chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
          if (!tabs[0]) {
            sendResponse({ success: false, error: 'Nenhuma aba ativa encontrada' });
            return;
          }
          try {
            await startCapture(tabs[0].id);
            sendResponse({ success: true });
          } catch (error) {
            sendResponse({ success: false, error: error.message });
          }
        });
        return true;

      case 'stop-capture':
        stopCapture();
        sendResponse({ success: true });
        return true;

      case 'audio-chunk':
        enqueueChunk(message);
        return false;

      case 'audio-level':
        broadcastAudioLevel(typeof message.rms === 'number' ? message.rms : 0);
        return false;

      case 'offscreen-error':
        // Erro fatal no offscreen — tenta restart automático
        (async () => {
          const ok = await tryAutoRestart('offscreen-error');
          if (!ok) {
            await stopCapture({ silent: true });
            notifyPopup({
              action: 'error',
              severity: 'error',
              message: `Captura caiu: ${message.message || 'erro no offscreen'}`
            });
          }
        })();
        return false;

      case 'full-session-audio':
        // Responde só depois do arquivo estar em disco: é essa confirmação que
        // autoriza o offscreen a apagar a cópia do IndexedDB.
        saveFullSessionAudio(message)
          .then(() => sendResponse({ success: true }))
          .catch((err) => {
            console.error('Erro ao salvar áudio da sessão:', err);
            notifyPopup({
              action: 'error',
              severity: 'warn',
              message: `Não foi possível salvar o áudio original: ${err.message} (cópia mantida para nova tentativa)`
            });
            sendResponse({ success: false, error: err.message });
          });
        return true;

      case 'get-status':
        chrome.storage.local.get(['isCapturing', 'currentTabId'], (res) => {
          sendResponse({
            isCapturing: res.isCapturing || isCapturing,
            currentTabId: res.currentTabId || currentTabId
          });
        });
        return true;

      case 'get-transcriptions': {
        const tKey = `transcriptions_${message.tabId || currentTabId}`;
        chrome.storage.local.get([tKey], (data) => {
          sendResponse({ transcriptions: data[tKey] || [] });
        });
        return true;
      }

      case 'get-overlay-state': {
        (async () => {
          let tabId = currentTabId;
          if (sender?.tab?.id) tabId = sender.tab.id;
          const tKey = `transcriptions_${tabId}`;
          const data = await chrome.storage.local.get([
            tKey, 'widgetVisible', 'showOriginal', 'isCapturing',
            'currentTabId', 'captureStartTime', 'audioSegmentMinutes',
            'saveOriginalAudio', 'overlayCaptionsMode', 'overlayClickThrough',
            'overlayGeometry', 'sourceLanguage'
          ]);
          sendResponse({
            transcriptions: data[tKey] || [],
            visible: data.widgetVisible !== false,
            showOriginal: data.showOriginal !== false,
            isCapturing: !!data.isCapturing,
            isCurrentTab: data.currentTabId === tabId,
            captureStartTime: data.captureStartTime || null,
            segmentMinutes: clampSegmentMinutes(data.audioSegmentMinutes),
            saveOriginalAudio: data.saveOriginalAudio !== false,
            captionsMode: !!data.overlayCaptionsMode,
            clickThrough: !!data.overlayClickThrough,
            geometry: data.overlayGeometry || null,
            sourceLanguage: data.sourceLanguage || 'en'
          });
        })();
        return true;
      }

      case 'toggle-widget': {
        (async () => {
          const display = await chrome.storage.local.get(['showOriginal']);
          // Grava antes de injetar: ensureOverlayInTab lê widgetVisible.
          await chrome.storage.local.set({ widgetVisible: message.visible });

          broadcastToOverlays({
            action: 'toggle-widget',
            visible: message.visible,
            showOriginal: display.showOriginal !== false
          });

          if (message.visible) {
            const target = message.tabId
              || (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id
              || currentTabId;
            if (target != null) await ensureOverlayInTab(target);
          }
          sendResponse({ success: true });
        })().catch(() => {
          sendResponse({ success: false });
        });
        return true;
      }

      case 'widget-closed':
        chrome.storage.local.set({ widgetVisible: false });
        notifyPopup({ action: 'widget-closed' });
        return false;

      case 'overlay-pref-changed':
        // Overlay reportando mudança de captions/click-through (vinda da página)
        chrome.storage.local.set({
          overlayCaptionsMode: !!message.captionsMode,
          overlayClickThrough: !!message.clickThrough
        });
        return false;

      case 'clear-transcriptions': {
        const targetTab = message.tabId || currentTabId;
        if (targetTab == null) {
          sendResponse({ success: false, error: 'Sem aba alvo' });
          return true;
        }
        const clearKey = `transcriptions_${targetTab}`;
        chrome.storage.local.set({ [clearKey]: [] }, () => {
          translationContext.delete(targetTab);
          sendResponse({ success: true });
        });
        return true;
      }

      case 'save-settings':
        sendResponse({ success: true });
        return true;

      case 'quick-translate':
        quickTranslate(message)
          .then((translation) => sendResponse({ success: true, translation }))
          .catch((error) => sendResponse({ success: false, error: humanizeError(error) }));
        return true;

      case 'summarize-meeting':
        summarizeMeeting(message)
          .then((data) => sendResponse({ success: true, ...data }))
          .catch((error) => sendResponse({ success: false, error: humanizeError(error) }));
        return true;

      case 'toggle-star': {
        const tab = message.tabId || currentTabId;
        toggleStar(tab, message.id, message.starred)
          .then(() => sendResponse({ success: true }))
          .catch((e) => sendResponse({ success: false, error: e.message }));
        return true;
      }

      case 'restore-transcriptions': {
        const tab = message.tabId || currentTabId;
        restoreTranscriptions(tab, message.items || [])
          .then(() => sendResponse({ success: true }))
          .catch((e) => sendResponse({ success: false, error: e.message }));
        return true;
      }

      case 'get-rich-status':
        sendResponse({
          isCapturing,
          queueLength: chunkQueue.length,
          isProcessing,
          silence: silenceFlag,
          rms: lastRmsLevel,
          lastTranscriptionAt,
          lastDetectedLanguage
        });
        return true;

      case 'focus-quick-reply': {
        const tab = message.tabId || currentTabId;
        if (tab != null) notifyContentScript(tab, { action: 'focus-quick-reply' });
        sendResponse({ success: true });
        return true;
      }

      case 'overlay-quick-translate':
        quickTranslate(message)
          .then((translation) => sendResponse({ success: true, translation }))
          .catch((error) => sendResponse({ success: false, error: humanizeError(error) }));
        return true;

      case 'test-groq-key':
        testGroqKey(message.apiKey).then(result => sendResponse(result));
        return true;

      case 'test-openai-key':
        testOpenAIKey(message.apiKey).then(result => sendResponse(result));
        return true;
    }
  }
  return false;
});

async function testGroqKey(apiKey) {
  try {
    const response = await fetchWithTimeout('https://api.groq.com/openai/v1/models', {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    }, 5000);
    return { valid: response.ok };
  } catch {
    return { valid: false };
  }
}

async function testOpenAIKey(apiKey) {
  try {
    const response = await fetchWithTimeout('https://api.openai.com/v1/models', {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    }, 5000);
    return { valid: response.ok };
  } catch {
    return { valid: false };
  }
}
