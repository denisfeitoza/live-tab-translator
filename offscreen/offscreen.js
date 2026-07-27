let mediaStream = null;
let isRecording = false;
let audioContext = null;
let recordingStream = null;

let chunkDurationMs = 5000;

// ── Overlap recorders ──
// O recorder atual é parado, MAS antes disso, o próximo já foi iniciado, com
// uma sobreposição (CHUNK_OVERLAP_MS). Isso elimina o "buraco" entre chunks
// onde palavras eram perdidas. O Whisper recebe o tail do chunk anterior como
// "prompt" no service worker, então tende a NÃO repetir as palavras duplicadas.
const CHUNK_OVERLAP_MS = 250;
let chunkRecorders = [];                  // { rec, chunks, startedAt, stopAt, voiceMaxRms }
let chunkRotationTimer = null;

// ── Silence detection ──
const SILENCE_RMS_THRESHOLD = 0.008;      // ~ -42 dBFS, conservador
const SILENCE_SAMPLE_INTERVAL_MS = 100;
const RMS_BROADCAST_INTERVAL_MS = 150;    // taxa de stream do nível p/ overlay/popup
let silenceAnalyser = null;
let silenceTimer = null;
let silenceBuffer = null;
let currentRmsMax = 0;                    // RMS máximo "global" (compartilhado entre overlap)
let lastRmsBroadcastAt = 0;

/** Gravação contínua da sessão (download) — serializada para evitar corrida com "Parar". */
let sessionPipeline = Promise.resolve();

let sessionRecorder = null;
const sessionChunks = [];
let saveSessionAudio = false;
let sessionMimeType = 'audio/webm';
let sessionRotationTimer = null;
let sessionPartIndex = 1;
let sessionFilenameBase = '';

const DEFAULT_SEGMENT_MS = 3 * 60 * 1000;
let sessionSegmentMs = DEFAULT_SEGMENT_MS;

const PERSIST_FLUSH_MS = 4000;
let persistFlushTimer = null;
let persistMeta = null;
const persistQueue = [];

let keepalivePort = null;

function ensureKeepalivePort() {
  if (keepalivePort) return;
  try {
    keepalivePort = chrome.runtime.connect({ name: 'ltt-keepalive-port' });
    keepalivePort.onDisconnect.addListener(() => {
      keepalivePort = null;
      if (isRecording) setTimeout(ensureKeepalivePort, 500);
    });
  } catch (_) {
    keepalivePort = null;
  }
}

function closeKeepalivePort() {
  if (keepalivePort) {
    try { keepalivePort.disconnect(); } catch (_) { /* ignore */ }
    keepalivePort = null;
  }
}

// ── IndexedDB ──
const DB_NAME = 'ltt-audio-db';
const DB_STORE = 'segments';

function openAudioDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        const store = db.createObjectStore(DB_STORE, { keyPath: 'id' });
        store.createIndex('sessionId', 'sessionId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbRun(mode, fn) {
  const db = await openAudioDB();
  try {
    const tx = db.transaction(DB_STORE, mode);
    const store = tx.objectStore(DB_STORE);
    const txDone = new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error || new Error('IDB tx aborted'));
    });
    const result = await fn(store);
    await txDone;
    return result;
  } finally {
    db.close();
  }
}

function dbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function persistAppendBlobs(blobs) {
  if (!persistMeta || blobs.length === 0) return;
  const meta = persistMeta;
  await dbRun('readwrite', (store) => new Promise((resolve, reject) => {
    const getReq = store.get(meta.id);
    getReq.onerror = () => reject(getReq.error);
    getReq.onsuccess = () => {
      const existing = getReq.result;
      const record = existing
        ? { ...existing, blobs: existing.blobs.concat(blobs) }
        : { ...meta, blobs, createdAt: Date.now() };
      const putReq = store.put(record);
      putReq.onerror = () => reject(putReq.error);
      putReq.onsuccess = () => resolve();
    };
  }));
}

async function persistDelete(id) {
  await dbRun('readwrite', (store) => dbReq(store.delete(id)));
}

async function persistGetAll() {
  return await dbRun('readonly', (store) => dbReq(store.getAll()));
}

function startPersistFlush() {
  stopPersistFlush();
  persistFlushTimer = setInterval(() => {
    if (persistQueue.length === 0) return;
    const batch = persistQueue.splice(0, persistQueue.length);
    persistAppendBlobs(batch).catch((e) => {
      console.error('IndexedDB persist falhou:', e);
      if (persistQueue.length < 200) persistQueue.unshift(...batch);
    });
  }, PERSIST_FLUSH_MS);
}

function stopPersistFlush() {
  if (persistFlushTimer != null) {
    clearInterval(persistFlushTimer);
    persistFlushTimer = null;
  }
}

async function flushPersistNow() {
  if (persistQueue.length === 0) return;
  const batch = persistQueue.splice(0, persistQueue.length);
  await persistAppendBlobs(batch).catch((e) => {
    console.error('IndexedDB flush final falhou:', e);
  });
}

/**
 * Entrega um segmento ao Service Worker para download.
 *
 * O blob URL é criado AQUI porque o offscreen é contexto DOM — o Service Worker
 * não tem URL.createObjectURL. E vai como string, porque ArrayBuffer não
 * sobrevive à serialização do sendMessage (chegava como {} do outro lado, e o
 * download era descartado em silêncio).
 *
 * Lança se o SW não confirmar que o arquivo chegou ao disco. Quem chama só pode
 * apagar a cópia do IndexedDB quando esta promise resolve.
 */
async function downloadSegmentViaSW(blob, { partIndex, filenameBase }) {
  const blobUrl = URL.createObjectURL(blob);
  try {
    const res = await chrome.runtime.sendMessage({
      target: 'service-worker',
      action: 'full-session-audio',
      blobUrl,
      mimeType: blob.type,
      partIndex,
      filenameBase
    });
    if (!res || !res.success) {
      throw new Error(res?.error || 'Service Worker não confirmou o download');
    }
  } finally {
    // Seguro: o SW só responde depois do download concluir.
    URL.revokeObjectURL(blobUrl);
  }
}

async function recoverOrphanAudio() {
  try {
    const all = await persistGetAll();
    if (!all || all.length === 0) return;
    for (const rec of all) {
      try {
        if (!rec.blobs || rec.blobs.length === 0) {
          await persistDelete(rec.id);
          continue;
        }
        const blob = new Blob(rec.blobs, { type: rec.mimeType || 'audio/webm' });
        if (blob.size < 22) {
          await persistDelete(rec.id);
          continue;
        }
        await downloadSegmentViaSW(blob, {
          partIndex: rec.partIndex,
          filenameBase: (rec.filenameBase || 'recovered') + '-recovered'
        });
        // Só apaga com o arquivo confirmado em disco. Se falhar, o registro
        // fica e é tentado de novo no próximo start do Service Worker.
        await persistDelete(rec.id);
      } catch (e) {
        console.error('Falha ao recuperar segmento órfão (mantido no DB):', e);
      }
    }
  } catch (e) {
    console.error('recoverOrphanAudio falhou:', e);
  }
}

function clearSessionRotationTimer() {
  if (sessionRotationTimer != null) {
    clearTimeout(sessionRotationTimer);
    sessionRotationTimer = null;
  }
}

function scheduleSessionRotation() {
  clearSessionRotationTimer();
  if (!saveSessionAudio || !isRecording) return;
  sessionRotationTimer = setTimeout(() => {
    sessionRotationTimer = null;
    if (!isRecording || !saveSessionAudio || !recordingStream) return;
    runSessionExclusive(() => closeSessionSegment({ rotate: true }));
  }, sessionSegmentMs);
}

function runSessionExclusive(fn) {
  sessionPipeline = sessionPipeline.then(fn).catch((e) => {
    console.error('Sessão de áudio:', e);
  });
  return sessionPipeline;
}

function closeSessionSegment({ rotate, userStop }) {
  return new Promise((resolve) => {
    const sr = sessionRecorder;
    const segMeta = persistMeta;
    if (!sr || sr.state === 'inactive') {
      if (userStop) {
        sessionChunks.length = 0;
        cleanupMedia();
      }
      resolve();
      return;
    }

    sessionRecorder = null;
    clearSessionRotationTimer();

    const partToSend = sessionPartIndex;
    const mime = sr.mimeType || sessionMimeType;

    sr.onstop = async () => {
      try {
        await flushPersistNow();

        if (sessionChunks.length > 0) {
          const blob = new Blob(sessionChunks, { type: mime });
          sessionChunks.length = 0;
          if (blob.size > 0) {
            try {
              await downloadSegmentViaSW(blob, {
                partIndex: partToSend,
                filenameBase: sessionFilenameBase
              });
              // Arquivo confirmado em disco → pode soltar a cópia do DB.
              if (segMeta) await persistDelete(segMeta.id).catch(() => {});
            } catch (sendErr) {
              console.error('Falha ao salvar segmento (mantido no DB):', sendErr);
            }
          } else if (segMeta) {
            await persistDelete(segMeta.id).catch(() => {});
          }
        } else if (segMeta) {
          try {
            const rec = await dbRun('readonly', (store) => dbReq(store.get(segMeta.id)));
            if (rec && rec.blobs && rec.blobs.length > 0) {
              const blob = new Blob(rec.blobs, { type: rec.mimeType || mime });
              if (blob.size >= 22) {
                await downloadSegmentViaSW(blob, {
                  partIndex: rec.partIndex,
                  filenameBase: rec.filenameBase
                });
                await persistDelete(segMeta.id).catch(() => {});
              } else {
                await persistDelete(segMeta.id).catch(() => {});
              }
            } else {
              await persistDelete(segMeta.id).catch(() => {});
            }
          } catch (e) {
            console.error('Falha ao drenar DB para download (mantido no DB):', e);
          }
        }
      } catch (e) {
        console.error('Erro ao finalizar segmento de sessão:', e);
      }

      if (userStop) {
        stopPersistFlush();
        cleanupMedia();
        resolve();
        return;
      }

      if (rotate && isRecording && saveSessionAudio && recordingStream) {
        sessionPartIndex += 1;
        startSessionRecorder();
        scheduleSessionRotation();
      }

      resolve();
    };

    try {
      if (sr.state === 'recording' && typeof sr.requestData === 'function') {
        sr.requestData();
      }
    } catch (_) { /* ignore */ }
    sr.stop();
  });
}

function startSessionRecorder() {
  sessionChunks.length = 0;
  persistQueue.length = 0;
  persistMeta = {
    id: `${sessionFilenameBase || 'session'}-part${String(sessionPartIndex).padStart(2, '0')}-${Date.now()}`,
    sessionId: sessionFilenameBase,
    partIndex: sessionPartIndex,
    filenameBase: sessionFilenameBase,
    mimeType: sessionMimeType
  };
  sessionRecorder = new MediaRecorder(recordingStream, { mimeType: sessionMimeType });
  sessionRecorder.ondataavailable = (event) => {
    if (event.data.size > 0) {
      sessionChunks.push(event.data);
      persistQueue.push(event.data);
    }
  };
  const sliceMs = 250;
  try {
    sessionRecorder.start(sliceMs);
  } catch (_) {
    sessionRecorder.start();
  }
  startPersistFlush();
}

function stopSilenceMonitor() {
  if (silenceTimer != null) {
    clearInterval(silenceTimer);
    silenceTimer = null;
  }
  if (silenceAnalyser) {
    try { silenceAnalyser.disconnect(); } catch (_) { /* ignore */ }
    silenceAnalyser = null;
  }
  silenceBuffer = null;
  currentRmsMax = 0;
}

function startSilenceMonitor(source) {
  stopSilenceMonitor();
  try {
    silenceAnalyser = audioContext.createAnalyser();
    silenceAnalyser.fftSize = 2048;
    silenceAnalyser.smoothingTimeConstant = 0;
    source.connect(silenceAnalyser);
    silenceBuffer = new Float32Array(silenceAnalyser.fftSize);
    silenceTimer = setInterval(() => {
      if (!silenceAnalyser) return;
      silenceAnalyser.getFloatTimeDomainData(silenceBuffer);
      let sum = 0;
      for (let i = 0; i < silenceBuffer.length; i++) {
        const v = silenceBuffer[i];
        sum += v * v;
      }
      const rms = Math.sqrt(sum / silenceBuffer.length);
      if (rms > currentRmsMax) currentRmsMax = rms;
      // Atualiza voiceMaxRms de cada recorder ativo
      for (const ch of chunkRecorders) {
        if (rms > ch.voiceMaxRms) ch.voiceMaxRms = rms;
      }
      // Broadcast nível para overlay/popup (throttled)
      const now = Date.now();
      if (now - lastRmsBroadcastAt >= RMS_BROADCAST_INTERVAL_MS) {
        lastRmsBroadcastAt = now;
        try {
          chrome.runtime.sendMessage({
            target: 'service-worker',
            action: 'audio-level',
            rms
          });
        } catch (_) { /* ignore */ }
      }
    }, SILENCE_SAMPLE_INTERVAL_MS);
  } catch (e) {
    console.warn('Silence monitor falhou:', e);
  }
}

function clearChunkRotationTimer() {
  if (chunkRotationTimer != null) {
    clearTimeout(chunkRotationTimer);
    chunkRotationTimer = null;
  }
}

function startChunkRecorder() {
  if (!isRecording || !recordingStream) return;
  const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
    ? 'audio/webm;codecs=opus'
    : 'audio/webm';

  const rec = new MediaRecorder(recordingStream, { mimeType });
  const entry = {
    rec,
    chunks: [],
    startedAt: Date.now(),
    voiceMaxRms: 0,
    stopTimer: null
  };

  rec.ondataavailable = (event) => {
    if (event.data.size > 0) entry.chunks.push(event.data);
  };

  rec.onstop = () => {
    chunkRecorders = chunkRecorders.filter((c) => c !== entry);
    if (entry.stopTimer != null) {
      clearTimeout(entry.stopTimer);
      entry.stopTimer = null;
    }
    if (entry.chunks.length === 0) return;
    const blob = new Blob(entry.chunks, { type: 'audio/webm' });
    if (blob.size < 1500) return;
    const hadVoice = entry.voiceMaxRms >= SILENCE_RMS_THRESHOLD;
    sendChunk(blob, hadVoice, entry.voiceMaxRms).catch((e) => console.error('sendChunk falhou:', e));
  };

  try {
    rec.start();
  } catch (e) {
    console.error('Não foi possível iniciar MediaRecorder do chunk:', e);
    notifySwError(`Falha no MediaRecorder: ${e.message}`);
    return;
  }
  chunkRecorders.push(entry);

  // Cada recorder vive exatamente chunkDurationMs. A sobreposição com o próximo
  // recorder vem do timer de rotação (que dispara CHUNK_OVERLAP_MS antes).
  entry.stopTimer = setTimeout(() => {
    entry.stopTimer = null;
    if (entry.rec.state === 'recording') {
      try { entry.rec.stop(); } catch (_) { /* ignore */ }
    }
  }, chunkDurationMs);
}

function rotateChunkRecorder() {
  if (!isRecording) return;
  // Apenas inicia o próximo — os anteriores param sozinhos via stopTimer.
  // Isso garante chunks de duração consistente (chunkDurationMs) e overlap
  // de exatamente CHUNK_OVERLAP_MS entre vizinhos.
  startChunkRecorder();
  scheduleChunkRotation();
}

function scheduleChunkRotation() {
  clearChunkRotationTimer();
  if (!isRecording) return;
  // Próxima rotação acontece chunkDurationMs - overlap depois,
  // garantindo overlap consistente independente de jitter.
  const next = Math.max(1000, chunkDurationMs - CHUNK_OVERLAP_MS);
  chunkRotationTimer = setTimeout(rotateChunkRecorder, next);
}

function stopAllChunkRecorders() {
  clearChunkRotationTimer();
  for (const entry of [...chunkRecorders]) {
    if (entry.stopTimer != null) {
      clearTimeout(entry.stopTimer);
      entry.stopTimer = null;
    }
    if (entry.rec.state === 'recording') {
      try { entry.rec.stop(); } catch (_) { /* ignore */ }
    }
  }
  chunkRecorders = [];
}

function notifySwError(message) {
  try {
    chrome.runtime.sendMessage({ target: 'service-worker', action: 'offscreen-error', message });
  } catch (_) { /* ignore */ }
}

function forceCleanupAfterError() {
  isRecording = false;
  saveSessionAudio = false;
  clearSessionRotationTimer();
  stopAllChunkRecorders();
  stopSilenceMonitor();
  stopPersistFlush();
  sessionPartIndex = 1;
  sessionFilenameBase = '';
  sessionPipeline = Promise.resolve();
  closeKeepalivePort();

  const sr = sessionRecorder;
  sessionRecorder = null;
  if (sr && sr.state !== 'inactive') {
    sr.onstop = () => {};
    sr.stop();
  }

  sessionChunks.length = 0;
  persistQueue.length = 0;
  cleanupMedia();
}

async function startCapture(streamId, chunkDuration, options = {}) {
  try {
    if (isRecording) {
      stopCapture();
      await sessionPipeline.catch(() => {});
    }

    await recoverOrphanAudio().catch((e) => console.warn('Recovery falhou:', e));

    ensureKeepalivePort();

    saveSessionAudio = options.saveOriginalAudio !== false;

    if (typeof options.segmentMs === 'number' && Number.isFinite(options.segmentMs)) {
      const minMs = 30 * 1000;
      const maxMs = 30 * 60 * 1000;
      sessionSegmentMs = Math.min(maxMs, Math.max(minMs, options.segmentMs));
    } else {
      sessionSegmentMs = DEFAULT_SEGMENT_MS;
    }

    if (chunkDuration) {
      chunkDurationMs = Math.max(2000, chunkDuration * 1000);
    }

    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      }
    });

    audioContext = new AudioContext();
    const source = audioContext.createMediaStreamSource(mediaStream);
    const destination = audioContext.createMediaStreamDestination();
    source.connect(destination);
    source.connect(audioContext.destination);

    recordingStream = destination.stream;
    isRecording = true;

    startSilenceMonitor(source);

    if (saveSessionAudio) {
      sessionMimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : 'audio/webm';
      sessionFilenameBase = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      sessionPartIndex = 1;
      startSessionRecorder();
      scheduleSessionRotation();
    }

    startChunkRecorder();
    scheduleChunkRotation();
  } catch (error) {
    console.error('Erro ao capturar áudio:', error);
    forceCleanupAfterError();
    notifySwError(`Erro na captura: ${error.message}`);
    chrome.runtime.sendMessage({
      target: 'popup',
      action: 'error',
      severity: 'error',
      message: `Erro na captura: ${error.message}`
    });
  }
}

async function sendChunk(blob, hadVoice, rms) {
  try {
    const base64 = await blobToBase64(blob);
    chrome.runtime.sendMessage({
      target: 'service-worker',
      action: 'audio-chunk',
      audioBase64: base64,
      hadVoice,
      rms: typeof rms === 'number' ? rms : 0
    });
  } catch (error) {
    console.error('Erro ao enviar chunk:', error);
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64 = reader.result.split(',')[1];
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function cleanupMedia() {
  closeKeepalivePort();
  stopPersistFlush();
  stopSilenceMonitor();

  if (audioContext) {
    audioContext.close().catch(() => {});
    audioContext = null;
  }

  if (mediaStream) {
    mediaStream.getTracks().forEach(track => track.stop());
    mediaStream = null;
  }

  recordingStream = null;
  saveSessionAudio = false;
  sessionFilenameBase = '';
  sessionPartIndex = 1;
  persistMeta = null;
}

function stopCapture() {
  isRecording = false;
  clearSessionRotationTimer();
  stopAllChunkRecorders();
  stopSilenceMonitor();

  if (saveSessionAudio || sessionRecorder) {
    runSessionExclusive(() =>
      closeSessionSegment({ rotate: false, userStop: true })
    );
    return;
  }

  sessionChunks.length = 0;
  persistQueue.length = 0;
  cleanupMedia();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'offscreen') return;

  switch (message.action) {
    case 'start-capture':
      startCapture(message.streamId, message.chunkDuration, {
        saveOriginalAudio: message.saveOriginalAudio !== false,
        segmentMs: message.segmentMs
      });
      break;
    case 'stop-capture':
      stopCapture();
      break;
    case 'open-keepalive':
      ensureKeepalivePort();
      break;
    case 'recover-orphan-audio':
      recoverOrphanAudio().catch((e) => console.warn('recover-orphan failed:', e));
      break;
  }
});

recoverOrphanAudio().catch(() => {});
