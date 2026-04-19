document.addEventListener('DOMContentLoaded', init);

const elements = {};
let isCapturing = false;
let activeTabId = null;            // aba ativa quando o popup abriu
let capturedTabId = null;          // aba que está realmente sendo capturada
const displayedEntries = new Map();// key → DOM node (evita Set sem cap)
const transcriptionData = [];      // espelho local (mais novo no fim, p/ export)
const DISPLAY_CAP = 1000;
let widgetVisible = false;
let searchQuery = '';
let starOnly = false;
let lastSummary = null;
let undoSnapshot = null;           // backup para Desfazer ao limpar
let undoTimer = null;

const LANG_NAMES = {
  auto: 'inglês',
  en: 'inglês', ar: 'árabe', ur: 'urdu', es: 'espanhol', fr: 'francês',
  de: 'alemão', zh: 'chinês', ja: 'japonês', ko: 'coreano', ru: 'russo',
  hi: 'hindi', tr: 'turco'
};

async function init() {
  cacheElements();
  await loadSettings();
  bindEvents();

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tabs[0]?.id || null;

  // Descobre a aba realmente sendo capturada (pode ser diferente da ativa)
  const status = await sendMessageAsync({ action: 'get-status' });
  capturedTabId = status?.currentTabId ?? activeTabId;

  checkCurrentStatus(status);
  loadTranscriptions();
  updateQuickTargetLabel();

  // Puxa status rico para preencher chips imediatamente
  const rich = await sendMessageAsync({ action: 'get-rich-status' });
  if (rich) updateRichStatus(rich);
}

function sendMessageAsync(payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(payload, (resp) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(resp);
      });
    } catch {
      resolve(null);
    }
  });
}

function cacheElements() {
  elements.btnCapture = document.getElementById('btn-capture');
  elements.btnCaptureText = document.getElementById('btn-capture-text');
  elements.btnWidget = document.getElementById('btn-widget');
  elements.btnWidgetText = document.getElementById('btn-widget-text');
  elements.btnSettings = document.getElementById('btn-settings');
  elements.btnBack = document.getElementById('btn-back');
  elements.btnSave = document.getElementById('btn-save');
  elements.btnClear = document.getElementById('btn-clear');
  elements.btnExport = document.getElementById('btn-export');
  elements.exportMenu = document.getElementById('export-menu');
  elements.panelMain = document.getElementById('panel-main');
  elements.panelSettings = document.getElementById('panel-settings');
  elements.statusBar = document.getElementById('status-bar');
  elements.statusText = document.getElementById('status-text');
  elements.sourceLang = document.getElementById('source-lang');
  elements.groqApiKey = document.getElementById('groq-api-key');
  elements.openaiApiKey = document.getElementById('openai-api-key');
  elements.transcriptionProvider = document.getElementById('transcription-provider');
  elements.chunkDuration = document.getElementById('chunk-duration');
  elements.chunkValue = document.getElementById('chunk-value');
  elements.translationProvider = document.getElementById('translation-provider');
  elements.showOriginal = document.getElementById('show-original');
  elements.showOverlay = document.getElementById('show-overlay');
  elements.saveOriginalAudio = document.getElementById('save-original-audio');
  elements.audioSegment = document.getElementById('audio-segment');
  elements.keysSessionOnly = document.getElementById('keys-session-only');
  elements.meetingContext = document.getElementById('meeting-context');
  elements.transcriptionsList = document.getElementById('transcriptions-list');
  elements.emptyState = document.getElementById('empty-state');
  elements.saveFeedback = document.getElementById('save-feedback');
  elements.searchInput = document.getElementById('search-input');
  elements.searchClear = document.getElementById('search-clear');
  elements.quickInput = document.getElementById('quick-input');
  elements.quickTargetLabel = document.getElementById('quick-target-label');
  elements.quickTranslateBtn = document.getElementById('quick-translate-btn');
  elements.quickTranslateText = document.getElementById('quick-translate-text');
  elements.quickCopyBtn = document.getElementById('quick-copy-btn');
  elements.quickClearBtn = document.getElementById('quick-clear-btn');
  elements.quickResult = document.getElementById('quick-result');
  elements.toastContainer = document.getElementById('toast-container');
  elements.statusMeta = document.getElementById('status-meta');
  elements.statusQueue = document.getElementById('status-queue');
  elements.statusLast = document.getElementById('status-last');
  elements.statusLang = document.getElementById('status-lang');
  elements.statusSilence = document.getElementById('status-silence');
  elements.statusMeter = document.getElementById('status-meter');
  elements.lastCard = document.getElementById('last-utterance-card');
  elements.lastTime = document.getElementById('last-time');
  elements.lastOriginal = document.getElementById('last-original');
  elements.lastTranslated = document.getElementById('last-translated');
  elements.btnCopyLast = document.getElementById('btn-copy-last');
  elements.btnReplyLast = document.getElementById('btn-reply-last');
  elements.btnCopyLast30 = document.getElementById('btn-copy-last30');
  elements.btnSummarize = document.getElementById('btn-summarize');
  elements.btnFilterStar = document.getElementById('btn-filter-star');
  elements.summaryModal = document.getElementById('summary-modal');
  elements.summaryClose = document.getElementById('summary-close');
  elements.summaryGenerate = document.getElementById('summary-generate');
  elements.summaryCopy = document.getElementById('summary-copy');
  elements.summaryDownload = document.getElementById('summary-download');
  elements.summaryLoading = document.getElementById('summary-loading');
  elements.summaryOutput = document.getElementById('summary-output');
  elements.summaryEmpty = document.getElementById('summary-empty');
  elements.summaryMeta = document.getElementById('summary-meta');
}

function bindEvents() {
  elements.btnCapture.addEventListener('click', toggleCapture);
  elements.btnWidget.addEventListener('click', toggleWidget);
  elements.btnSettings.addEventListener('click', showSettings);
  elements.btnClear.addEventListener('click', clearTranscriptions);
  elements.btnExport.addEventListener('click', toggleExportMenu);
  elements.exportMenu.querySelectorAll('button[data-format]').forEach((b) => {
    b.addEventListener('click', () => handleExport(b.dataset.format));
  });
  elements.btnBack.addEventListener('click', () => {
    saveSettings();
    showMain();
  });
  elements.btnSave.addEventListener('click', saveSettings);
  elements.chunkDuration.addEventListener('input', updateChunkLabel);
  elements.sourceLang.addEventListener('change', updateQuickTargetLabel);

  elements.searchInput.addEventListener('input', () => {
    searchQuery = elements.searchInput.value.trim().toLowerCase();
    elements.searchClear.classList.toggle('hidden', !searchQuery);
    applySearchFilter();
  });
  elements.searchClear.addEventListener('click', () => {
    elements.searchInput.value = '';
    searchQuery = '';
    elements.searchClear.classList.add('hidden');
    applySearchFilter();
    elements.searchInput.focus();
  });

  elements.quickTranslateBtn.addEventListener('click', runQuickTranslate);
  elements.quickInput.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      runQuickTranslate();
    }
  });
  elements.quickCopyBtn.addEventListener('click', copyQuickResult);
  elements.quickClearBtn.addEventListener('click', () => {
    elements.quickInput.value = '';
    elements.quickResult.textContent = '';
    elements.quickResult.classList.add('hidden');
    elements.quickCopyBtn.disabled = true;
    elements.quickInput.focus();
  });

  document.querySelectorAll('.toggle-key-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.target);
      target.type = target.type === 'password' ? 'text' : 'password';
    });
  });

  // Fechar export menu ao clicar fora
  document.addEventListener('click', (e) => {
    if (elements.exportMenu.classList.contains('hidden')) return;
    if (!elements.exportMenu.contains(e.target) && e.target !== elements.btnExport && !elements.btnExport.contains(e.target)) {
      elements.exportMenu.classList.add('hidden');
    }
  });

  // Última fala (#3)
  elements.btnCopyLast.addEventListener('click', copyLastUtterance);
  elements.btnReplyLast.addEventListener('click', replyToLastUtterance);
  elements.btnCopyLast30.addEventListener('click', copyLast30Seconds);
  elements.btnSummarize.addEventListener('click', openSummary);

  // Filtro de destacadas (#34)
  elements.btnFilterStar.addEventListener('click', () => {
    starOnly = !starOnly;
    elements.btnFilterStar.classList.toggle('active', starOnly);
    elements.btnFilterStar.setAttribute('aria-pressed', String(starOnly));
    applySearchFilter();
  });

  // Modal de resumo (#36)
  elements.summaryClose.addEventListener('click', () => closeSummary());
  elements.summaryModal.addEventListener('click', (e) => {
    if (e.target === elements.summaryModal) closeSummary();
  });
  elements.summaryGenerate.addEventListener('click', generateSummary);
  elements.summaryCopy.addEventListener('click', copySummary);
  elements.summaryDownload.addEventListener('click', downloadSummary);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !elements.summaryModal.classList.contains('hidden')) {
      closeSummary();
    }
  });

  chrome.runtime.onMessage.addListener(handleMessage);
}

function handleMessage(message) {
  if (message.target !== 'popup') return;

  switch (message.action) {
    case 'transcription-result':
      addTranscription(message);
      updateLastUtterance(message);
      break;
    case 'status-update':
      updateStatus(message.status);
      break;
    case 'rich-status':
      updateRichStatus(message);
      break;
    case 'audio-level':
      updateAudioMeter(message.rms || 0);
      break;
    case 'error':
      showToast(message.message, message.severity || 'error');
      break;
    case 'widget-closed':
      widgetVisible = false;
      updateWidgetButton();
      break;
  }
}

async function toggleCapture() {
  if (isCapturing) {
    chrome.runtime.sendMessage({ action: 'stop-capture' });
    updateStatus('idle');
  } else {
    const localMeta = await chrome.storage.local.get([
      'groqApiKey', 'openaiApiKey', 'transcriptionProvider', 'keysSessionOnly'
    ]);
    let settings = localMeta;
    if (localMeta.keysSessionOnly) {
      const sess = await chrome.storage.session.get(['groqApiKey', 'openaiApiKey']);
      settings = { ...localMeta, groqApiKey: sess.groqApiKey || '', openaiApiKey: sess.openaiApiKey || '' };
    }

    const provider = settings.transcriptionProvider || 'groq';
    const hasKey = provider === 'groq'
      ? !!String(settings.groqApiKey || '').trim()
      : !!String(settings.openaiApiKey || '').trim();

    if (!hasKey) {
      const name = provider === 'groq' ? 'Groq' : 'OpenAI';
      showError(`Configure sua chave API ${name} primeiro nas configurações`, 'warn');
      showSettings();
      return;
    }

    await chrome.storage.local.set({ sourceLanguage: elements.sourceLang.value });

    updateStatus('processing');
    chrome.runtime.sendMessage({ action: 'start-capture' }, (response) => {
      if (response?.success) {
        updateStatus('capturing');
        capturedTabId = activeTabId;
        clearLocalView();
      } else {
        updateStatus('error');
        showError(response?.error || 'Erro ao iniciar captura', 'error');
      }
    });
  }
}

function clearLocalView() {
  displayedEntries.clear();
  transcriptionData.length = 0;
  elements.transcriptionsList.innerHTML = '';
  elements.emptyState.classList.remove('hidden');
  if (elements.lastCard) elements.lastCard.classList.add('hidden');
}

function updateStatus(status) {
  const captureStates = ['capturing', 'transcribing', 'translating'];
  isCapturing = captureStates.includes(status);

  elements.statusBar.className = `status-${isCapturing ? 'capturing' : status}`;

  const statusMessages = {
    idle: 'Pronto',
    capturing: 'Capturando…',
    transcribing: 'Transcrevendo…',
    translating: 'Traduzindo…',
    processing: 'Iniciando…',
    error: 'Erro'
  };

  elements.statusText.textContent = statusMessages[status] || status;
  elements.btnCaptureText.textContent = isCapturing ? 'Parar' : 'Iniciar Captura';
  elements.btnCapture.classList.toggle('capturing', isCapturing);
  elements.btnCapture.setAttribute('aria-label', isCapturing ? 'Parar captura' : 'Iniciar captura de áudio');

  elements.btnWidget.disabled = !isCapturing;
  elements.statusMeta.classList.toggle('hidden', !isCapturing);
  elements.statusMeter.classList.toggle('hidden', !isCapturing);

  if (!isCapturing) {
    widgetVisible = false;
    updateWidgetButton();
    resetAudioMeter();
  }
}

function updateRichStatus(s) {
  if (s.queueLength != null) {
    elements.statusQueue.textContent = s.queueLength > 0
      ? `fila ${s.queueLength}`
      : 'fila 0';
    elements.statusQueue.classList.toggle('warn', s.queueLength > 5);
  }
  if (s.lastTranscriptionAt) {
    const ago = Math.max(0, Math.floor((Date.now() - s.lastTranscriptionAt) / 1000));
    elements.statusLast.textContent = ago < 60 ? `${ago}s atrás` : `${Math.floor(ago / 60)}min atrás`;
  } else {
    elements.statusLast.textContent = '—';
  }
  if (s.lastDetectedLanguage) {
    elements.statusLang.textContent = s.lastDetectedLanguage.toUpperCase();
  } else {
    elements.statusLang.textContent = '—';
  }
  elements.statusSilence.classList.toggle('hidden', !s.silence);
}

function updateAudioMeter(rms) {
  if (!isCapturing) return;
  // Normaliza ~0.0 - 0.2 → 0..1 (vozes raramente passam de 0.2 RMS)
  const norm = Math.min(1, Math.max(0, rms / 0.15));
  const bars = elements.statusMeter.querySelectorAll('.meter-bar');
  const lit = Math.round(norm * bars.length);
  bars.forEach((b, i) => {
    b.classList.toggle('on', i < lit);
    b.classList.toggle('hot', i === bars.length - 1 && lit === bars.length);
  });
}

function resetAudioMeter() {
  if (!elements.statusMeter) return;
  elements.statusMeter.querySelectorAll('.meter-bar').forEach((b) => {
    b.classList.remove('on', 'hot');
  });
}

function updateLastUtterance(data) {
  elements.lastCard.classList.remove('hidden');
  elements.lastTime.textContent = data.timestamp || '';
  if (elements.showOriginal.checked && data.original) {
    elements.lastOriginal.textContent = data.original;
    elements.lastOriginal.classList.remove('hidden');
  } else {
    elements.lastOriginal.classList.add('hidden');
  }
  elements.lastTranslated.textContent = data.translated || '';
  elements.lastCard.dataset.lastOriginal = data.original || '';
  elements.lastCard.dataset.lastTranslated = data.translated || '';
}

async function copyLastUtterance() {
  const text = elements.lastCard.dataset.lastTranslated || '';
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    flashChip(elements.btnCopyLast, 'Copiado!');
  } catch (e) {
    showToast('Falha ao copiar: ' + e.message, 'error');
  }
}

async function replyToLastUtterance() {
  const orig = elements.lastCard.dataset.lastOriginal || '';
  if (!orig) return;
  const targetTab = capturedTabId ?? activeTabId;
  // Abre quick reply no overlay com a frase pré-carregada
  if (targetTab != null) {
    chrome.tabs.sendMessage(targetTab, {
      action: 'focus-quick-reply',
      seedFromOriginal: orig
    }).catch(() => {});
  }
  // Alternativa: cola no quick reply do popup
  elements.quickInput.value = `Responder a: "${orig}"\n\n`;
  elements.quickInput.focus();
}

async function copyLast30Seconds() {
  const cutoff = Date.now() - 30_000;
  const recent = transcriptionData
    .filter((d) => (d.timestampMs || 0) >= cutoff)
    .sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
  if (recent.length === 0) {
    showToast('Nada nos últimos 30 segundos', 'info');
    return;
  }
  const text = recent
    .map((d) => `[${d.timestamp}] ${d.translated}`)
    .join('\n');
  try {
    await navigator.clipboard.writeText(text);
    flashChip(elements.btnCopyLast30, `Copiado (${recent.length})`);
  } catch (e) {
    showToast('Falha: ' + e.message, 'error');
  }
}

function flashChip(btn, text) {
  const orig = btn.textContent;
  btn.textContent = text;
  btn.classList.add('flashed');
  setTimeout(() => {
    btn.textContent = orig;
    btn.classList.remove('flashed');
  }, 1300);
}

function toggleWidget() {
  widgetVisible = !widgetVisible;
  updateWidgetButton();
  chrome.runtime.sendMessage({ action: 'toggle-widget', visible: widgetVisible });
}

function updateWidgetButton() {
  elements.btnWidgetText.textContent = widgetVisible ? 'Ocultar Widget' : 'Mostrar Widget';
  elements.btnWidget.classList.toggle('widget-active', widgetVisible);
}

function entryKey(data) {
  return data.id || `${data.timestampMs ?? data.timestamp}|${data.original}|${data.translated}`;
}

// Sempre prepend (mais novo no topo). `historic=true` indica recuperação inicial,
// onde a lista vem ordenada do mais antigo pro mais novo, então iteramos em ordem
// reversa para o resultado final ficar com mais novo no topo.
function addTranscription(data) {
  const key = entryKey(data);
  if (displayedEntries.has(key)) return;

  elements.emptyState.classList.add('hidden');

  const item = document.createElement('div');
  item.className = 'transcription-item';
  if (data.starred) item.classList.add('starred');
  item.dataset.id = key;
  item.dataset.starred = data.starred ? '1' : '0';
  item.dataset.searchHaystack = `${data.original}\n${data.translated}`.toLowerCase();

  const showOrig = elements.showOriginal.checked;
  const safeTime = escapeHtml(data.timestamp || '');

  item.innerHTML = `
    <div class="transcription-row">
      <div class="transcription-time">${safeTime}</div>
      <div class="transcription-actions">
        <button class="star-btn icon-btn-sm" type="button" title="Destacar" aria-label="Destacar">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="${data.starred ? '#f59e0b' : 'none'}" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
          </svg>
        </button>
        <button class="copy-btn icon-btn-sm" type="button" title="Copiar" aria-label="Copiar">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2"/>
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
          </svg>
        </button>
      </div>
    </div>
    ${showOrig ? `<div class="transcription-original">${escapeHtml(data.original)}</div>` : ''}
    <div class="transcription-translated">${escapeHtml(data.translated)}</div>
  `;

  item.querySelector('.copy-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    navigator.clipboard.writeText(`[${data.timestamp}] ${data.translated}`).catch(() => {});
    flashTemporary(item, 'Copiado');
  });

  item.querySelector('.star-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleStar(item, data);
  });

  elements.transcriptionsList.prepend(item);
  displayedEntries.set(key, item);
  transcriptionData.push(data);

  // Cap: remove DO FIM (mais antigos visualmente)
  while (elements.transcriptionsList.children.length > DISPLAY_CAP) {
    const last = elements.transcriptionsList.lastChild;
    if (!last) break;
    // Remove da map também
    for (const [k, node] of displayedEntries) {
      if (node === last) { displayedEntries.delete(k); break; }
    }
    last.remove();
  }
  // Cap do espelho local
  if (transcriptionData.length > DISPLAY_CAP) {
    transcriptionData.splice(0, transcriptionData.length - DISPLAY_CAP);
  }

  applySearchFilterTo(item);
}

function toggleStar(item, data) {
  const newStarred = !(item.dataset.starred === '1');
  item.dataset.starred = newStarred ? '1' : '0';
  item.classList.toggle('starred', newStarred);
  const svg = item.querySelector('.star-btn svg');
  if (svg) svg.setAttribute('fill', newStarred ? '#f59e0b' : 'none');

  // Atualiza espelho local
  const idx = transcriptionData.findIndex((d) => entryKey(d) === entryKey(data));
  if (idx >= 0) transcriptionData[idx].starred = newStarred;
  data.starred = newStarred;

  // Persiste
  const targetTab = capturedTabId ?? activeTabId;
  if (targetTab != null) {
    sendMessageAsync({
      action: 'toggle-star',
      tabId: targetTab,
      id: data.id || data.timestampMs,
      starred: newStarred
    });
  }
  if (starOnly) applySearchFilter();
}

function flashTemporary(element, text) {
  const orig = element.style.outline;
  element.style.outline = '2px solid var(--success)';
  setTimeout(() => { element.style.outline = orig; }, 600);
  console.debug(text);
}

function applySearchFilter() {
  const items = elements.transcriptionsList.querySelectorAll('.transcription-item');
  let visible = 0;
  items.forEach((it) => {
    const haystack = it.dataset.searchHaystack || '';
    const isStar = it.dataset.starred === '1';
    const matchSearch = !searchQuery || haystack.includes(searchQuery);
    const matchStar = !starOnly || isStar;
    const match = matchSearch && matchStar;
    it.classList.toggle('hidden', !match);
    if (match) visible++;
  });
  elements.emptyState.classList.toggle('hidden', visible > 0 || items.length === 0);
}

function applySearchFilterTo(item) {
  let hide = false;
  if (searchQuery) {
    const haystack = item.dataset.searchHaystack || '';
    if (!haystack.includes(searchQuery)) hide = true;
  }
  if (starOnly && item.dataset.starred !== '1') hide = true;
  if (hide) item.classList.add('hidden');
}

function clearTranscriptions() {
  // Usa a aba CAPTURADA, não a ativa
  const targetTab = capturedTabId ?? activeTabId;
  if (targetTab == null) return;
  if (transcriptionData.length === 0) return;

  // Snapshot para Desfazer
  undoSnapshot = {
    tabId: targetTab,
    items: transcriptionData.map((d) => ({ ...d }))
  };

  chrome.runtime.sendMessage({
    action: 'clear-transcriptions',
    tabId: targetTab
  });
  clearLocalView();
  elements.lastCard.classList.add('hidden');

  showToast(`${undoSnapshot.items.length} transcrições removidas`, 'warn', {
    actionLabel: 'Desfazer',
    onAction: undoClear,
    timeout: 6000
  });

  if (undoTimer) clearTimeout(undoTimer);
  undoTimer = setTimeout(() => {
    undoSnapshot = null;
    undoTimer = null;
  }, 6500);
}

async function undoClear() {
  if (!undoSnapshot) return;
  const snap = undoSnapshot;
  undoSnapshot = null;
  if (undoTimer) { clearTimeout(undoTimer); undoTimer = null; }

  const resp = await sendMessageAsync({
    action: 'restore-transcriptions',
    tabId: snap.tabId,
    items: snap.items
  });
  if (!resp?.success) {
    showToast('Falha ao desfazer: ' + (resp?.error || ''), 'error');
    return;
  }
  // Reidrata UI
  clearLocalView();
  snap.items.forEach((d) => addTranscription(d));
  if (snap.items.length > 0) updateLastUtterance(snap.items[snap.items.length - 1]);
  showToast('Restaurado', 'info');
}

function toggleExportMenu(e) {
  e?.stopPropagation();
  elements.exportMenu.classList.toggle('hidden');
}

async function handleExport(format) {
  elements.exportMenu.classList.add('hidden');
  if (transcriptionData.length === 0) {
    showError('Nada para exportar ainda', 'info');
    return;
  }

  const sorted = [...transcriptionData].sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let content = '';
  let filename = `transcricao-${ts}.txt`;
  let mime = 'text/plain;charset=utf-8';

  if (format === 'txt') {
    content = sorted.map((d) => `[${d.timestamp}] ${d.translated}`).join('\n');
  } else if (format === 'md') {
    filename = `transcricao-${ts}.md`;
    mime = 'text/markdown;charset=utf-8';
    content = `# Transcrição da reunião — ${ts}\n\n` +
      sorted.map((d) => `**${d.timestamp}** — ${d.translated}` +
        (d.original ? `\n> _${d.original}_` : '')).join('\n\n');
  } else if (format === 'srt') {
    filename = `transcricao-${ts}.srt`;
    mime = 'application/x-subrip;charset=utf-8';
    content = toSrt(sorted);
  } else if (format === 'json') {
    filename = `transcricao-${ts}.json`;
    mime = 'application/json;charset=utf-8';
    content = JSON.stringify(sorted, null, 2);
  } else if (format === 'copy') {
    const text = sorted.map((d) => `[${d.timestamp}] ${d.translated}`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      showError('Copiado para a área de transferência!', 'info');
    } catch (e) {
      showError('Falha ao copiar: ' + e.message, 'error');
    }
    return;
  }

  downloadString(content, filename, mime);
}

function toSrt(items) {
  // Sem segmentação fina por palavra: assume duração de 4s por entrada se não souber
  const out = [];
  let baseMs = items[0]?.timestampMs || Date.now();
  items.forEach((d, i) => {
    const startMs = (d.timestampMs ?? (baseMs + i * 4000)) - baseMs;
    const endMs = startMs + 4000;
    out.push(String(i + 1));
    out.push(`${msToSrtTime(startMs)} --> ${msToSrtTime(endMs)}`);
    out.push(d.translated);
    out.push('');
  });
  return out.join('\n');
}

function msToSrtTime(ms) {
  if (ms < 0) ms = 0;
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const msR = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(msR).padStart(3, '0')}`;
}

function downloadString(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 100);
}

// Mantido para compat; agora redireciona para o toast
function showError(message, severity = 'error') {
  showToast(message, severity);
}

function showToast(message, severity = 'info', opts = {}) {
  const toast = document.createElement('div');
  toast.className = `toast toast-${severity}`;
  toast.setAttribute('role', severity === 'error' ? 'alert' : 'status');

  const text = document.createElement('span');
  text.className = 'toast-text';
  text.textContent = message;
  toast.appendChild(text);

  if (opts.actionLabel && typeof opts.onAction === 'function') {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.type = 'button';
    btn.textContent = opts.actionLabel;
    btn.addEventListener('click', () => {
      try { opts.onAction(); } finally { dismiss(); }
    });
    toast.appendChild(btn);
  }

  const close = document.createElement('button');
  close.className = 'toast-close';
  close.type = 'button';
  close.setAttribute('aria-label', 'Fechar');
  close.innerHTML = '&times;';
  close.addEventListener('click', dismiss);
  toast.appendChild(close);

  elements.toastContainer.appendChild(toast);

  // Limita a 4 toasts
  while (elements.toastContainer.children.length > 4) {
    elements.toastContainer.firstChild.remove();
  }

  const ttl = opts.timeout != null
    ? opts.timeout
    : severity === 'error' ? 6000 : severity === 'warn' ? 5000 : 3500;
  const timer = setTimeout(dismiss, ttl);

  function dismiss() {
    clearTimeout(timer);
    toast.classList.add('leaving');
    setTimeout(() => { try { toast.remove(); } catch (_) { /* ignore */ } }, 250);
  }
}

function showSettings() {
  elements.panelMain.classList.add('hidden');
  elements.panelSettings.classList.remove('hidden');
}

function showMain() {
  elements.panelSettings.classList.add('hidden');
  elements.panelMain.classList.remove('hidden');
}

async function loadSettings() {
  const settings = await chrome.storage.local.get([
    'groqApiKey', 'openaiApiKey', 'transcriptionProvider',
    'sourceLanguage', 'chunkDuration',
    'translationProvider', 'showOriginal', 'showOverlay', 'saveOriginalAudio',
    'audioSegmentMinutes', 'keysSessionOnly', 'meetingContext'
  ]);

  const keysSessionOnly = !!settings.keysSessionOnly;
  elements.keysSessionOnly.checked = keysSessionOnly;

  if (keysSessionOnly) {
    const sess = await chrome.storage.session.get(['groqApiKey', 'openaiApiKey']);
    if (sess.groqApiKey) elements.groqApiKey.value = sess.groqApiKey;
    if (sess.openaiApiKey) elements.openaiApiKey.value = sess.openaiApiKey;
  } else {
    if (settings.groqApiKey) elements.groqApiKey.value = settings.groqApiKey;
    if (settings.openaiApiKey) elements.openaiApiKey.value = settings.openaiApiKey;
  }
  if (settings.transcriptionProvider) elements.transcriptionProvider.value = settings.transcriptionProvider;
  if (settings.sourceLanguage) elements.sourceLang.value = settings.sourceLanguage;
  if (settings.chunkDuration) {
    elements.chunkDuration.value = settings.chunkDuration;
    updateChunkLabel();
  }
  if (settings.translationProvider) elements.translationProvider.value = settings.translationProvider;
  if (settings.showOriginal !== undefined) elements.showOriginal.checked = settings.showOriginal;
  if (settings.showOverlay !== undefined) elements.showOverlay.checked = settings.showOverlay;
  elements.saveOriginalAudio.checked = settings.saveOriginalAudio !== false;
  if (settings.meetingContext) elements.meetingContext.value = settings.meetingContext;

  const allowedSegments = ['1', '3', '5', '10', '20'];
  const segVal = String(settings.audioSegmentMinutes ?? 3);
  elements.audioSegment.value = allowedSegments.includes(segVal) ? segVal : '3';
}

async function saveSettings() {
  const keysSessionOnly = elements.keysSessionOnly.checked;
  const groqKey = elements.groqApiKey.value.trim();
  const openaiKey = elements.openaiApiKey.value.trim();

  const settings = {
    transcriptionProvider: elements.transcriptionProvider.value,
    sourceLanguage: elements.sourceLang.value,
    chunkDuration: parseInt(elements.chunkDuration.value, 10),
    translationProvider: elements.translationProvider.value,
    showOriginal: elements.showOriginal.checked,
    showOverlay: elements.showOverlay.checked,
    saveOriginalAudio: elements.saveOriginalAudio.checked,
    audioSegmentMinutes: parseInt(elements.audioSegment.value, 10) || 3,
    keysSessionOnly,
    meetingContext: elements.meetingContext.value.trim()
  };

  if (keysSessionOnly) {
    settings.groqApiKey = '';
    settings.openaiApiKey = '';
  } else {
    settings.groqApiKey = groqKey;
    settings.openaiApiKey = openaiKey;
  }

  await chrome.storage.local.set(settings);

  if (keysSessionOnly) {
    await chrome.storage.session.set({
      groqApiKey: groqKey,
      openaiApiKey: openaiKey
    });
  } else {
    await chrome.storage.session.remove(['groqApiKey', 'openaiApiKey']);
  }

  elements.saveFeedback.classList.remove('hidden');
  setTimeout(() => elements.saveFeedback.classList.add('hidden'), 2000);
  updateQuickTargetLabel();
}

function updateChunkLabel() {
  elements.chunkValue.textContent = `${elements.chunkDuration.value}s`;
}

function updateQuickTargetLabel() {
  const code = elements.sourceLang.value;
  elements.quickTargetLabel.textContent = LANG_NAMES[code] || code;
}

function checkCurrentStatus(status) {
  if (status?.isCapturing) {
    updateStatus('capturing');
    chrome.storage.local.get(['widgetVisible'], (data) => {
      widgetVisible = !!data.widgetVisible;
      updateWidgetButton();
    });
  }
}

function loadTranscriptions() {
  const targetTab = capturedTabId ?? activeTabId;
  if (targetTab == null) return;

  const key = `transcriptions_${targetTab}`;
  chrome.storage.local.get([key], (data) => {
    const list = data[key] || [];
    if (list.length === 0) return;
    list.forEach((d) => addTranscription(d));
    updateLastUtterance(list[list.length - 1]);
  });
}

// ── Resumo (#36) ──
function openSummary() {
  if (transcriptionData.length === 0) {
    showToast('Sem transcrições para resumir', 'info');
    return;
  }
  elements.summaryModal.classList.remove('hidden');
  elements.summaryEmpty.classList.remove('hidden');
  elements.summaryOutput.classList.add('hidden');
  elements.summaryLoading.classList.add('hidden');
  elements.summaryGenerate.disabled = false;
  elements.summaryCopy.disabled = !lastSummary;
  elements.summaryDownload.disabled = !lastSummary;
  if (lastSummary) {
    elements.summaryEmpty.classList.add('hidden');
    elements.summaryOutput.textContent = lastSummary.summary;
    elements.summaryOutput.classList.remove('hidden');
    elements.summaryMeta.textContent = `Resumo de ${lastSummary.lines} falas · ${lastSummary.generatedAt}`;
  }
}

function closeSummary() {
  elements.summaryModal.classList.add('hidden');
}

async function generateSummary() {
  const targetTab = capturedTabId ?? activeTabId;
  if (targetTab == null) {
    showToast('Sem aba alvo', 'error');
    return;
  }
  elements.summaryEmpty.classList.add('hidden');
  elements.summaryOutput.classList.add('hidden');
  elements.summaryLoading.classList.remove('hidden');
  elements.summaryGenerate.disabled = true;
  elements.summaryMeta.textContent = '';

  const resp = await sendMessageAsync({
    action: 'summarize-meeting',
    tabId: targetTab,
    mode: transcriptionData.length > 80 ? 'full' : 'short'
  });
  elements.summaryLoading.classList.add('hidden');
  elements.summaryGenerate.disabled = false;

  if (!resp?.success) {
    elements.summaryEmpty.classList.remove('hidden');
    elements.summaryEmpty.textContent = `Falha: ${resp?.error || 'erro desconhecido'}`;
    return;
  }
  lastSummary = {
    summary: resp.summary,
    lines: resp.lines,
    generatedAt: new Date().toLocaleTimeString('pt-BR')
  };
  elements.summaryOutput.textContent = lastSummary.summary;
  elements.summaryOutput.classList.remove('hidden');
  elements.summaryMeta.textContent = `Resumo de ${lastSummary.lines} falas · ${lastSummary.generatedAt}`;
  elements.summaryCopy.disabled = false;
  elements.summaryDownload.disabled = false;
}

async function copySummary() {
  if (!lastSummary) return;
  try {
    await navigator.clipboard.writeText(lastSummary.summary);
    showToast('Resumo copiado', 'info');
  } catch (e) {
    showToast('Falha ao copiar: ' + e.message, 'error');
  }
}

function downloadSummary() {
  if (!lastSummary) return;
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const md = `# Resumo da reunião — ${ts}\n\n` +
    `_Gerado a partir de ${lastSummary.lines} falas._\n\n` +
    lastSummary.summary;
  downloadString(md, `resumo-reuniao-${ts}.md`, 'text/markdown;charset=utf-8');
}

async function runQuickTranslate() {
  const text = elements.quickInput.value.trim();
  if (!text) {
    elements.quickInput.focus();
    return;
  }
  const target = elements.sourceLang.value || 'en';
  if (target === 'auto') {
    showError('Defina o idioma de origem (não use "auto") para responder na hora', 'warn');
    return;
  }
  setQuickBusy(true);
  elements.quickResult.textContent = '';
  elements.quickResult.classList.add('hidden');

  const resp = await sendMessageAsync({
    action: 'quick-translate',
    text,
    targetLanguage: target
  });

  setQuickBusy(false);
  if (!resp?.success) {
    showError(`Quick reply: ${resp?.error || 'falhou'}`, 'error');
    return;
  }
  elements.quickResult.textContent = resp.translation;
  elements.quickResult.classList.remove('hidden');
  elements.quickCopyBtn.disabled = false;
}

function setQuickBusy(busy) {
  elements.quickTranslateBtn.disabled = busy;
  elements.quickTranslateText.textContent = busy ? 'Traduzindo…' : 'Traduzir';
}

async function copyQuickResult() {
  const text = elements.quickResult.textContent;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    const orig = elements.quickCopyBtn.textContent;
    elements.quickCopyBtn.textContent = 'Copiado!';
    setTimeout(() => { elements.quickCopyBtn.textContent = orig; }, 1200);
  } catch (e) {
    showError('Falha ao copiar: ' + e.message, 'error');
  }
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}
