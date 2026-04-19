(function () {
  if (document.getElementById('ltt-widget')) return;

  let isDragging = false;
  let isResizing = false;
  let isMinimized = false;
  let captionsMode = false;
  let clickThrough = false;
  let showOriginal = true;
  let quickReplyOpen = false;
  let quickReplyTarget = 'en';
  // Map para conseguir limitar tamanho (substitui Set sem cap)
  const overlayDisplayed = new Map(); // key → DOM node
  const OVERLAY_DISPLAY_CAP = 200;
  let restoredFromStorage = false;
  let dragX = 0, dragY = 0;
  let resizeStartW = 0, resizeStartH = 0, resizeStartX = 0, resizeStartY = 0;
  let resizeStartLeft = 0, resizeStartTop = 0;

  // Contador / tamanho estimado
  let captureStartTime = null;
  let isCapturing = false;
  let saveOriginalAudio = true;
  const ESTIMATED_KBPS = 128;
  let tickerTimer = null;
  let positionSaveTimer = null;
  const POSITION_SAVE_DELAY = 400;

  function safeSendMessage(msg) {
    try {
      if (chrome?.runtime?.id) {
        chrome.runtime.sendMessage(msg).catch(() => {});
      }
    } catch {
      /* extension context invalidated */
    }
  }

  function persistOverlayPrefs() {
    safeSendMessage({
      action: 'overlay-pref-changed',
      captionsMode,
      clickThrough
    });
  }

  function schedulePersistGeometry(w) {
    if (positionSaveTimer) clearTimeout(positionSaveTimer);
    positionSaveTimer = setTimeout(() => {
      try {
        if (!chrome?.storage?.local) return;
        const rect = w.getBoundingClientRect();
        chrome.storage.local.set({
          overlayGeometry: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height)
          }
        });
      } catch (_) { /* ignore */ }
    }, POSITION_SAVE_DELAY);
  }

  function applyGeometry(w, geom) {
    if (!geom || typeof geom !== 'object') return;
    const maxLeft = Math.max(0, window.innerWidth - 280);
    const maxTop = Math.max(0, window.innerHeight - 160);
    const left = Math.min(maxLeft, Math.max(0, Number(geom.left) || 0));
    const top = Math.min(maxTop, Math.max(0, Number(geom.top) || 0));
    const width = Math.min(window.innerWidth * 0.9, Math.max(280, Number(geom.width) || 400));
    const height = Math.min(window.innerHeight * 0.8, Math.max(160, Number(geom.height) || 320));
    w.style.left = left + 'px';
    w.style.top = top + 'px';
    w.style.right = 'auto';
    w.style.bottom = 'auto';
    w.style.width = width + 'px';
    w.style.height = height + 'px';
  }

  function createWidget() {
    const w = document.createElement('div');
    w.id = 'ltt-widget';
    w.className = 'ltt-opacity-full';

    w.innerHTML = `
      <div id="ltt-resize" aria-hidden="true"></div>
      <div id="ltt-header">
        <div id="ltt-header-left">
          <span id="ltt-dot"></span>
          <span id="ltt-title">Live Translator</span>
          <span id="ltt-meter" class="ltt-hidden" aria-hidden="true">
            <span class="ltt-bar"></span>
            <span class="ltt-bar"></span>
            <span class="ltt-bar"></span>
            <span class="ltt-bar"></span>
          </span>
          <span id="ltt-stats" class="ltt-hidden">
            <span id="ltt-time">00:00</span>
            <span id="ltt-sep">·</span>
            <span id="ltt-size">0 MB</span>
          </span>
          <span id="ltt-queue" class="ltt-chip ltt-hidden" title="Chunks aguardando">fila 0</span>
          <span id="ltt-silence" class="ltt-chip ltt-silence ltt-hidden" title="Silêncio">silêncio</span>
        </div>
        <div id="ltt-controls">
          <button id="ltt-btn-quick" title="Responder agora (Alt+Shift+R)" aria-label="Quick reply">⚡</button>
          <button id="ltt-btn-last30" title="Copiar últimos 30s" aria-label="Copiar últimos 30s">30s</button>
          <button id="ltt-btn-captions" title="Modo legendas (Alt+Shift+C)" aria-label="Modo legendas">CC</button>
          <button id="ltt-btn-clickthrough" title="Passar clique (Alt+Shift+P)" aria-label="Click-through">↗</button>
          <button id="ltt-btn-font" title="Tamanho da fonte" aria-label="Tamanho da fonte">A</button>
          <button id="ltt-btn-opacity" title="Opacidade" aria-label="Opacidade">◐</button>
          <button id="ltt-btn-clear" title="Limpar" aria-label="Limpar">⌫</button>
          <button id="ltt-btn-min" title="Minimizar" aria-label="Minimizar">−</button>
          <button id="ltt-btn-close" title="Ocultar (Esc)" aria-label="Ocultar widget">×</button>
        </div>
      </div>
      <div id="ltt-body">
        <div id="ltt-empty">Aguardando transcrições...</div>
      </div>
      <div id="ltt-captions" class="ltt-hidden">
        <div id="ltt-caption-text">…</div>
      </div>
      <div id="ltt-quickreply" class="ltt-hidden" role="region" aria-label="Quick reply">
        <div class="ltt-qr-header">
          <span>Responder agora <span class="ltt-qr-target" id="ltt-qr-target">inglês</span></span>
          <button id="ltt-qr-close" type="button" aria-label="Fechar quick reply">×</button>
        </div>
        <textarea id="ltt-qr-input" rows="2" placeholder="Digite em português… (Ctrl+Enter para traduzir)"></textarea>
        <div class="ltt-qr-actions">
          <button id="ltt-qr-translate" type="button">Traduzir</button>
          <button id="ltt-qr-copy" type="button" disabled>Copiar</button>
        </div>
        <div id="ltt-qr-result" class="ltt-hidden"></div>
      </div>
    `;

    document.body.appendChild(w);
    setupDrag(w);
    setupResize(w);
    setupButtons(w);
    setupKeyboard(w);
    return w;
  }

  function setupDrag(w) {
    const header = w.querySelector('#ltt-header');

    const start = (clientX, clientY, e) => {
      if (e.target.closest('#ltt-controls') || e.target.closest('#ltt-resize')) return;
      isDragging = true;
      const rect = w.getBoundingClientRect();
      dragX = clientX - rect.left;
      dragY = clientY - rect.top;
      w.style.transition = 'none';
      e.preventDefault();
    };
    const move = (clientX, clientY) => {
      if (!isDragging) return;
      const x = Math.max(0, Math.min(clientX - dragX, window.innerWidth - w.offsetWidth));
      const y = Math.max(0, Math.min(clientY - dragY, window.innerHeight - w.offsetHeight));
      w.style.left = x + 'px';
      w.style.top = y + 'px';
      w.style.right = 'auto';
      w.style.bottom = 'auto';
    };
    const end = () => {
      if (isDragging) {
        isDragging = false;
        w.style.transition = '';
        schedulePersistGeometry(w);
      }
    };

    header.addEventListener('mousedown', (e) => start(e.clientX, e.clientY, e));
    document.addEventListener('mousemove', (e) => move(e.clientX, e.clientY));
    document.addEventListener('mouseup', end);

    // Touch support (tablet/conversíveis)
    header.addEventListener('touchstart', (e) => {
      const t = e.touches[0];
      if (!t) return;
      start(t.clientX, t.clientY, e);
    }, { passive: false });
    document.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      if (t && isDragging) {
        move(t.clientX, t.clientY);
        e.preventDefault();
      }
    }, { passive: false });
    document.addEventListener('touchend', end);
  }

  function setupResize(w) {
    const handle = w.querySelector('#ltt-resize');

    const start = (clientX, clientY, e) => {
      isResizing = true;
      const rect = w.getBoundingClientRect();
      resizeStartW = rect.width;
      resizeStartH = rect.height;
      resizeStartX = clientX;
      resizeStartY = clientY;
      resizeStartLeft = rect.left;
      resizeStartTop = rect.top;
      w.style.transition = 'none';
      e.preventDefault();
      e.stopPropagation();
    };
    const move = (clientX, clientY) => {
      if (!isResizing) return;
      const dx = resizeStartX - clientX;
      const dy = resizeStartY - clientY;
      const newW = Math.max(280, resizeStartW + dx);
      const newH = Math.max(160, resizeStartH + dy);

      w.style.width = newW + 'px';
      w.style.height = newH + 'px';
      w.style.left = (resizeStartLeft - (newW - resizeStartW)) + 'px';
      w.style.top = (resizeStartTop - (newH - resizeStartH)) + 'px';
      w.style.right = 'auto';
      w.style.bottom = 'auto';
    };
    const end = () => {
      if (isResizing) {
        isResizing = false;
        w.style.transition = '';
        schedulePersistGeometry(w);
      }
    };

    handle.addEventListener('mousedown', (e) => start(e.clientX, e.clientY, e));
    document.addEventListener('mousemove', (e) => move(e.clientX, e.clientY));
    document.addEventListener('mouseup', end);

    handle.addEventListener('touchstart', (e) => {
      const t = e.touches[0];
      if (!t) return;
      start(t.clientX, t.clientY, e);
    }, { passive: false });
    document.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      if (t && isResizing) {
        move(t.clientX, t.clientY);
        e.preventDefault();
      }
    }, { passive: false });
    document.addEventListener('touchend', end);
  }

  const fontCycle = ['', 'ltt-font-sm', 'ltt-font-lg'];
  let fontIdx = 0;
  const opacityCycle = ['ltt-opacity-full', 'ltt-opacity-med', 'ltt-opacity-low'];
  let opacityIdx = 0;

  function setupButtons(w) {
    w.querySelector('#ltt-btn-min').addEventListener('click', () => {
      isMinimized = !isMinimized;
      w.classList.toggle('ltt-minimized', isMinimized);
      w.querySelector('#ltt-btn-min').textContent = isMinimized ? '+' : '−';
    });

    w.querySelector('#ltt-btn-close').addEventListener('click', () => {
      w.classList.remove('ltt-visible');
      safeSendMessage({ action: 'widget-closed' });
    });

    w.querySelector('#ltt-btn-clear').addEventListener('click', () => {
      const body = w.querySelector('#ltt-body');
      body.innerHTML = '<div id="ltt-empty">Aguardando transcrições...</div>';
      overlayDisplayed.clear();
      const cap = w.querySelector('#ltt-caption-text');
      if (cap) cap.textContent = '…';
    });

    w.querySelector('#ltt-btn-font').addEventListener('click', () => {
      fontCycle.forEach(c => { if (c) w.classList.remove(c); });
      fontIdx = (fontIdx + 1) % fontCycle.length;
      if (fontCycle[fontIdx]) w.classList.add(fontCycle[fontIdx]);
    });

    w.querySelector('#ltt-btn-opacity').addEventListener('click', () => {
      opacityCycle.forEach(c => w.classList.remove(c));
      opacityIdx = (opacityIdx + 1) % opacityCycle.length;
      w.classList.add(opacityCycle[opacityIdx]);
    });

    w.querySelector('#ltt-btn-captions').addEventListener('click', () => {
      toggleCaptionsMode();
    });

    w.querySelector('#ltt-btn-clickthrough').addEventListener('click', () => {
      toggleClickThrough();
    });

    w.querySelector('#ltt-btn-quick').addEventListener('click', () => {
      toggleQuickReply();
    });

    w.querySelector('#ltt-btn-last30').addEventListener('click', () => {
      copyLast30Seconds();
    });

    // Quick reply UI
    const qrInput = w.querySelector('#ltt-qr-input');
    const qrTranslate = w.querySelector('#ltt-qr-translate');
    const qrCopy = w.querySelector('#ltt-qr-copy');
    const qrClose = w.querySelector('#ltt-qr-close');
    const qrResult = w.querySelector('#ltt-qr-result');

    qrTranslate.addEventListener('click', () => runOverlayQuickTranslate());
    qrInput.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        runOverlayQuickTranslate();
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        toggleQuickReply(false);
      }
    });
    qrCopy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(qrResult.textContent);
        qrCopy.textContent = 'Copiado!';
        setTimeout(() => { qrCopy.textContent = 'Copiar'; }, 1200);
      } catch (_) { /* ignore */ }
    });
    qrClose.addEventListener('click', () => toggleQuickReply(false));
  }

  function toggleQuickReply(force) {
    const w = getWidget();
    const qr = w.querySelector('#ltt-quickreply');
    if (!qr) return;
    quickReplyOpen = typeof force === 'boolean' ? force : !quickReplyOpen;
    qr.classList.toggle('ltt-hidden', !quickReplyOpen);
    w.classList.toggle('ltt-qr-open', quickReplyOpen);
    if (quickReplyOpen) {
      const input = qr.querySelector('#ltt-qr-input');
      setTimeout(() => input?.focus(), 50);
    }
  }

  async function runOverlayQuickTranslate() {
    const w = getWidget();
    const input = w.querySelector('#ltt-qr-input');
    const result = w.querySelector('#ltt-qr-result');
    const btn = w.querySelector('#ltt-qr-translate');
    const copyBtn = w.querySelector('#ltt-qr-copy');
    const text = (input?.value || '').trim();
    if (!text) { input?.focus(); return; }

    btn.disabled = true;
    btn.textContent = 'Traduzindo…';
    result.classList.add('ltt-hidden');
    result.textContent = '';

    try {
      const resp = await new Promise((resolve) => {
        if (!chrome?.runtime?.id) return resolve({ success: false, error: 'sem extensão' });
        chrome.runtime.sendMessage(
          { action: 'overlay-quick-translate', text, targetLanguage: quickReplyTarget },
          (r) => {
            if (chrome.runtime.lastError) resolve({ success: false, error: chrome.runtime.lastError.message });
            else resolve(r);
          }
        );
      });
      if (!resp?.success) {
        result.textContent = `⚠ ${resp?.error || 'falhou'}`;
        result.classList.remove('ltt-hidden');
        result.style.borderLeftColor = '#ef4444';
      } else {
        result.textContent = resp.translation;
        result.classList.remove('ltt-hidden');
        result.style.borderLeftColor = '#22c55e';
        copyBtn.disabled = false;
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Traduzir';
    }
  }

  async function copyLast30Seconds() {
    const cutoff = Date.now() - 30_000;
    const items = [];
    overlayDisplayed.forEach((node, key) => {
      const ts = parseInt(String(key).split('|')[0], 10);
      if (Number.isFinite(ts) && ts >= cutoff) {
        const orig = node.querySelector('.ltt-msg-original')?.textContent || '';
        const trans = node.querySelector('.ltt-msg-translated')?.textContent || '';
        const time = node.querySelector('.ltt-msg-time')?.textContent || '';
        items.push({ ts, time, orig, trans });
      }
    });
    if (items.length === 0) {
      flashWidgetMessage('Nada nos últimos 30s');
      return;
    }
    items.sort((a, b) => a.ts - b.ts);
    const text = items.map((d) => `[${d.time}] ${d.trans}`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      flashWidgetMessage(`Copiado (${items.length})`);
    } catch (_) {
      flashWidgetMessage('Falha ao copiar');
    }
  }

  function flashWidgetMessage(text) {
    const w = getWidget();
    let toast = w.querySelector('.ltt-flash');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'ltt-flash';
      w.appendChild(toast);
    }
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toast.classList.remove('show'), 1400);
  }

  function toggleCaptionsMode() {
    captionsMode = !captionsMode;
    const w = getWidget();
    w.classList.toggle('ltt-captions-mode', captionsMode);
    const cap = w.querySelector('#ltt-captions');
    if (cap) cap.classList.toggle('ltt-hidden', !captionsMode);
    persistOverlayPrefs();
  }

  function toggleClickThrough() {
    clickThrough = !clickThrough;
    const w = getWidget();
    w.classList.toggle('ltt-click-through', clickThrough);
    persistOverlayPrefs();
  }

  function setupKeyboard(w) {
    // Esc fecha widget (somente quando widget está visível e foco está nele/dentro)
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const widget = document.getElementById('ltt-widget');
      if (!widget || !widget.classList.contains('ltt-visible')) return;
      // Não roubar Esc do form ativo da página
      const tag = (e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return;
      widget.classList.remove('ltt-visible');
      safeSendMessage({ action: 'widget-closed' });
    });
  }

  function getWidget() {
    return document.getElementById('ltt-widget') || createWidget();
  }

  function addEntry(data) {
    const key = `${data.timestampMs ?? data.timestamp}|${data.original}|${data.translated}`;
    if (overlayDisplayed.has(key)) return;

    const w = getWidget();
    const body = w.querySelector('#ltt-body');

    const empty = body.querySelector('#ltt-empty');
    if (empty) empty.remove();

    const msg = document.createElement('div');
    msg.className = 'ltt-msg';

    let html = `<div class="ltt-msg-time">${esc(data.timestamp)}</div>`;
    if (showOriginal && data.original) {
      html += `<div class="ltt-msg-original">${esc(data.original)}</div>`;
    }
    html += `<div class="ltt-msg-translated">${esc(data.translated)}</div>`;
    msg.innerHTML = html;

    body.prepend(msg);
    overlayDisplayed.set(key, msg);

    // Cap: remove DO FIM (mais antigos visualmente)
    while (body.querySelectorAll('.ltt-msg').length > OVERLAY_DISPLAY_CAP) {
      const last = body.querySelector('.ltt-msg:last-child');
      if (!last) break;
      for (const [k, node] of overlayDisplayed) {
        if (node === last) { overlayDisplayed.delete(k); break; }
      }
      last.remove();
    }

    // Atualiza caption (frase grande)
    const capEl = w.querySelector('#ltt-caption-text');
    if (capEl) capEl.textContent = data.translated;
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function formatElapsed(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`;
    return `${pad2(m)}:${pad2(s)}`;
  }

  function formatSize(elapsedMs) {
    if (!saveOriginalAudio) return '—';
    const seconds = elapsedMs / 1000;
    const mb = (ESTIMATED_KBPS / 8) * seconds / 1024;
    if (mb < 1) return `${Math.max(0, Math.round(mb * 1024))} KB`;
    if (mb < 1024) return `${mb.toFixed(mb < 10 ? 2 : 1)} MB`;
    return `${(mb / 1024).toFixed(2)} GB`;
  }

  function updateStatsDisplay() {
    const w = document.getElementById('ltt-widget');
    if (!w) return;
    const stats = w.querySelector('#ltt-stats');
    const timeEl = w.querySelector('#ltt-time');
    const sizeEl = w.querySelector('#ltt-size');
    if (!stats || !timeEl || !sizeEl) return;

    if (!isCapturing || !captureStartTime) {
      stats.classList.add('ltt-hidden');
      return;
    }
    stats.classList.remove('ltt-hidden');
    const elapsed = Date.now() - captureStartTime;
    timeEl.textContent = formatElapsed(elapsed);
    sizeEl.textContent = `~${formatSize(elapsed)}`;
  }

  function startTicker() {
    if (tickerTimer) return;
    updateStatsDisplay();
    tickerTimer = setInterval(updateStatsDisplay, 1000);
  }

  function stopTicker() {
    if (tickerTimer) {
      clearInterval(tickerTimer);
      tickerTimer = null;
    }
    updateStatsDisplay();
  }

  function esc(text) {
    const d = document.createElement('div');
    d.textContent = text;
    return d.innerHTML;
  }

  function applyInitialPrefs(captions, ct) {
    if (captions && !captionsMode) toggleCaptionsMode();
    if (ct && !clickThrough) toggleClickThrough();
  }

  function restoreFromStorageIfNeeded() {
    if (restoredFromStorage) return;
    restoredFromStorage = true;
    try {
      if (!chrome?.runtime?.id) return;
      chrome.runtime.sendMessage({ action: 'get-overlay-state' }, (state) => {
        if (chrome.runtime.lastError || !state) return;
        if (state.showOriginal !== undefined) showOriginal = !!state.showOriginal;
        if (state.saveOriginalAudio !== undefined) {
          saveOriginalAudio = !!state.saveOriginalAudio;
        }
        if (state.sourceLanguage) quickReplyTarget = state.sourceLanguage;
        const list = state.transcriptions || [];
        if (list.length > 0) {
          getWidget();
          list.forEach((entry) => addEntry(entry));
        }
        if (state.isCapturing && state.isCurrentTab) {
          isCapturing = true;
          captureStartTime = state.captureStartTime || Date.now();
          if (state.visible) {
            const w = getWidget();
            w.classList.add('ltt-visible');
          }
          startTicker();
        }
        applyInitialPrefs(!!state.captionsMode, !!state.clickThrough);
        if (state.geometry) {
          const w = getWidget();
          applyGeometry(w, state.geometry);
        }
        updateQuickReplyTargetLabel();
      });
    } catch {
      /* ignore */
    }
  }

  function updateQuickReplyTargetLabel() {
    const w = document.getElementById('ltt-widget');
    if (!w) return;
    const el = w.querySelector('#ltt-qr-target');
    if (!el) return;
    const NAMES = { en: 'inglês', ar: 'árabe', ur: 'urdu', es: 'espanhol', fr: 'francês', de: 'alemão', zh: 'chinês', ja: 'japonês', ko: 'coreano', ru: 'russo', hi: 'hindi', tr: 'turco', auto: 'inglês' };
    el.textContent = `→ ${NAMES[quickReplyTarget] || quickReplyTarget}`;
  }

  // Aplica nível RMS no medidor do header
  function updateOverlayMeter(rms) {
    const w = document.getElementById('ltt-widget');
    if (!w) return;
    const meter = w.querySelector('#ltt-meter');
    if (!meter) return;
    if (!isCapturing) { meter.classList.add('ltt-hidden'); return; }
    meter.classList.remove('ltt-hidden');
    const norm = Math.min(1, Math.max(0, rms / 0.15));
    const bars = meter.querySelectorAll('.ltt-bar');
    const lit = Math.round(norm * bars.length);
    bars.forEach((b, i) => {
      b.classList.toggle('on', i < lit);
    });
  }

  function updateOverlayRichStatus(s) {
    const w = document.getElementById('ltt-widget');
    if (!w) return;
    const queueEl = w.querySelector('#ltt-queue');
    const silenceEl = w.querySelector('#ltt-silence');
    if (queueEl) {
      if (s.queueLength > 0) {
        queueEl.classList.remove('ltt-hidden');
        queueEl.textContent = `fila ${s.queueLength}`;
      } else {
        queueEl.classList.add('ltt-hidden');
      }
    }
    if (silenceEl) silenceEl.classList.toggle('ltt-hidden', !s.silence);
  }

  try {
    if (chrome?.runtime?.id) {
      restoreFromStorageIfNeeded();

      chrome.runtime.onMessage.addListener((message) => {
        switch (message.action) {
          case 'show-overlay': {
            const w = getWidget();
            if (message.showOriginal !== undefined) {
              showOriginal = !!message.showOriginal;
            }
            if (message.captureStartTime) {
              captureStartTime = message.captureStartTime;
            }
            isCapturing = true;
            w.classList.add('ltt-visible');
            startTicker();
            break;
          }
          case 'hide-overlay': {
            const w = document.getElementById('ltt-widget');
            if (w) w.classList.remove('ltt-visible');
            isCapturing = false;
            captureStartTime = null;
            stopTicker();
            break;
          }
          case 'toggle-widget': {
            const w = getWidget();
            if (message.showOriginal !== undefined) {
              showOriginal = !!message.showOriginal;
            }
            if (message.visible) w.classList.add('ltt-visible');
            else w.classList.remove('ltt-visible');
            break;
          }
          case 'toggle-captions':
            toggleCaptionsMode();
            break;
          case 'toggle-clickthrough':
            toggleClickThrough();
            break;
          case 'focus-quick-reply': {
            getWidget().classList.add('ltt-visible');
            toggleQuickReply(true);
            const seed = message.seedFromOriginal;
            if (seed) {
              const input = document.getElementById('ltt-qr-input');
              if (input) input.value = `Resposta para: "${seed}"\n\n`;
            }
            break;
          }
          case 'audio-level':
            updateOverlayMeter(message.rms || 0);
            break;
          case 'rich-status':
            updateOverlayRichStatus(message);
            break;
          case 'transcription-result': {
            const w = getWidget();
            if (!w.classList.contains('ltt-visible')) {
              w.classList.add('ltt-visible');
            }
            if (!isCapturing) {
              isCapturing = true;
              if (!captureStartTime) captureStartTime = Date.now();
              startTicker();
            }
            addEntry(message);
            break;
          }
          case 'update-settings': {
            if (message.showOriginal !== undefined) {
              showOriginal = message.showOriginal;
            }
            if (message.saveOriginalAudio !== undefined) {
              saveOriginalAudio = !!message.saveOriginalAudio;
              updateStatsDisplay();
            }
            break;
          }
        }
      });
    }
  } catch {
    /* extension context invalidated */
  }
})();
