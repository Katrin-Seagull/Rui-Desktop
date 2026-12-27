// voice.js — тонкая браузерная обёртка голосового режима P4 (Rui Desktop).
//
// Вся проверяемая логика (ресемпл, VAD, очередь плеера, стейт-машина, backoff,
// base64) — в ./voice-logic.mjs и покрыта юнит-тестами (test/voice-logic.mjs).
// Здесь — только то, что требует браузера: WebSocket, getUserMedia, AudioContext,
// DOM. Подключается из hands.html как <script type="module"> и выставляет
// window.__RUI_VOICE__ = { open, close, toggleMute }.
//
// Архитектура (решение Екатерины 27.12): ТОНКИЙ клиент. Никаких локальных моделей
// голоса/семантики — всё вычисление на сервере (WS /hub/voice/ws, ai-hub).
// Бюджет слабого ПК: ресемпл и VAD в JS — дёшево (линейная интерполяция + RMS
// по кадрам), без FFT и без тяжёлых зависимостей.
//
// Протокол: см. docs/Голосовой режим P4.md (контракт зафиксирован 27.12).

import {
  resamplePcm16,
  VadMachine,
  PlayerPlanner,
  ConversationStateMachine,
  backoffDelay,
  splitChunks,
  pcm16ToBase64,
  base64ToPcm16,
  serverErrorText,
  formatSpeakingProgress,
} from "./voice-logic.mjs";

// ---------------------------------------------------------------------------
// Конфигурация и хранилище
// ---------------------------------------------------------------------------

// Паттерн хранилища следует за существующим: index.html держит адрес сервера в
// localStorage под ключом "rui_server_url". Отдельного хранилища хаб-токена в
// десктоп-приложении НЕТ (hands.html токен не хранит, хаб-UI — другой origin),
// поэтому токен сервис-аккаунта вводится на честном экране и хранится по тому же
// паттерну (localStorage, ключи rui_voice_*). Это зафиксировано в отчёте как риск.
const LS_URL = "rui_voice_url";
const LS_TOKEN = "rui_voice_token";
const LS_CONSENT = "rui_voice_consent";
const LS_VOICE = "rui_voice_voice";
const LS_SERVER_URL = "rui_server_url"; // ключ из index.html — читаем, не дублируем

// Совпадает с DEFAULT_HUB_URL в src-tauri/src/lib.rs.
const DEFAULT_HUB_URL = "https://disquisitive.duckdns.org:8093/hub/ui/";

const MIC_RATE = 16000; // контракт: микрофон 16 кГц PCM16 mono
const CHUNK_SAMPLES = MIC_RATE / 2; // чанки ~0.5 с
const PING_MS = 20000;
const AUTH_TIMEOUT_MS = 10000;

const V = {
  overlayOpen: false,
  built: false,
  machine: new ConversationStateMachine(),
  ws: null,
  intentionalClose: false,
  attempt: 0,
  reconnectTimer: null,
  authTimer: null,
  pingTimer: null,
  seq: 0,
  carry: null,
  muted: false,
  ended: true, // разговор не идёт
  vad: new VadMachine({ sampleRate: MIC_RATE, frameSize: 512, pauseMs: 600, minUtteranceMs: 300 }),
  planner: new PlayerPlanner(),
  micStream: null,
  micCtx: null,
  micSource: null,
  workletNode: null,
  scriptNode: null,
  captureMode: null, // "worklet" | "script"
  micError: null,
  playerCtx: null,
  currentSource: null,
  ttsSampleRate: 22050,
  voices: [],
  rtt: null,
  serverCurrentUtterance: null,
  serverSentenceTotal: 0,
  serverSentenceDone: 0,
  assistantBubbleOpen: false,
  indicatorLevel: 0,
  indicatorRaf: 0,
  el: {}, // ссылки на DOM
};

// ---------------------------------------------------------------------------
// Мелкие утилиты
// ---------------------------------------------------------------------------

function $(id) {
  return document.getElementById(id);
}

function nowHms() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}

function getVoiceUrl() {
  const saved = (localStorage.getItem(LS_URL) || "").trim();
  let base;
  if (saved) {
    base = saved;
  } else {
    const hub = (localStorage.getItem(LS_SERVER_URL) || DEFAULT_HUB_URL).trim().replace(/\/+$/, "");
    base = hub.replace(/^http:/, "ws:").replace(/^https:/, "wss:") + "/hub/voice/ws";
  }
  const voice = (localStorage.getItem(LS_VOICE) || "").trim();
  if (voice) {
    // Выбор голоса передаётся параметром URL: в фиксированном контракте WS нет
    // сообщения выбора голоса, а параметр — аддитивно (сервер, который его пока
    // не поддерживает, просто проигнорирует и отдаст голос по умолчанию).
    base += (base.includes("?") ? "&" : "?") + "voice=" + encodeURIComponent(voice);
  }
  return base;
}

function getToken() {
  return (localStorage.getItem(LS_TOKEN) || "").trim();
}

function hasConsent() {
  return localStorage.getItem(LS_CONSENT) === "1";
}

function float32ToInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    let v = f32[i];
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    out[i] = Math.round(v * 32767);
  }
  return out;
}

function sendJson(obj) {
  if (V.ws && V.ws.readyState === WebSocket.OPEN) {
    try {
      V.ws.send(JSON.stringify(obj));
    } catch (_) {
      /* соединение могло закрыться между проверкой и send — не критично */
    }
  }
}

// ---------------------------------------------------------------------------
// AudioWorklet: предпочтительный путь захвата микрофона
// ---------------------------------------------------------------------------
// Обоснование выбора (AGENTS.md п.2 — сравнение подходов):
//
// AudioWorklet (ВЫБРАНО):
//   + выполняется в отдельном аудио-потоке, не блокирует и не блокируется UI;
//   + нет щелчков/пропусков при нагрузке на главный поток (в отличие от
//     ScriptProcessor, который вызывается из main-потока и при лагах роняет кадры);
//   + современный стандарт, WebView2 (Chromium 131 по tauri.conf.json) его поддерживает;
//   − требует загрузку модуля: здесь модуль инлайнится через Blob URL, чтобы не
//     зависеть от пути к файлу worklet-а в asset-протоколе Tauri.
//
// ScriptProcessorNode (FALLBACK):
//   + работает везде, где есть Web Audio, включая старые WebView2 Runtime;
//   − deprecated, вызывается из main-потока (щелчки под нагрузкой), держит
//     буфер 4096 отсчётов.
//   Честно оговорено: fallback включается ТОЛЬКО если addModule/AudioWorkletNode
//   упал (старый рантайм, заблокированная загрузка модуля). Факт использования
//   fallback'а показывается в баннере — пользователь всегда знает, чем захвачен
//   микрофон.

const WORKLET_SRC = [
  'class RuiPcmProcessor extends AudioWorkletProcessor {',
  '  process(inputs) {',
  '    const input = inputs[0];',
  '    if (!input || input.length === 0 || !input[0]) return true;',
  '    let ch = input[0];',
  '    if (input.length > 1) {',
  '      const m = new Float32Array(ch.length);',
  '      for (let c = 0; c < input.length; c++) {',
  '        const s = input[c];',
  '        for (let i = 0; i < ch.length; i++) m[i] += s[i];',
  '      }',
  '      for (let i = 0; i < ch.length; i++) m[i] /= input.length;',
  '      ch = m;',
  '    }',
  '    const copy = new Float32Array(ch);',
  '    this.port.postMessage(copy, [copy.buffer]);',
  '    return true;',
  '  }',
  '}',
  'registerProcessor("rui-pcm-processor", RuiPcmProcessor);',
].join("\n");

let _workletUrl = null;
function workletUrl() {
  if (!_workletUrl) {
    _workletUrl = URL.createObjectURL(new Blob([WORKLET_SRC], { type: "application/javascript" }));
  }
  return _workletUrl;
}

// ---------------------------------------------------------------------------
// Построение DOM оверлея
// ---------------------------------------------------------------------------

const OVERLAY_HTML = `
<div id="rv-overlay" class="rv-hidden" role="dialog" aria-modal="true" aria-label="Разговор">
  <div class="rv-modal">
    <header class="rv-head">
      <span class="rv-dot rv-dot-idle" id="rv-dot"></span>
      <span class="rv-status" id="rv-status">Готов к разговору</span>
      <span class="rv-spacer"></span>
      <span class="rv-muted rv-rtt" id="rv-rtt"></span>
      <button id="rv-settings-btn" class="rv-iconbtn" title="Настройки голосового режима" aria-label="Настройки">⚙</button>
      <button id="rv-close-btn" class="rv-iconbtn" title="Закрыть окно разговора" aria-label="Закрыть">✕</button>
    </header>

    <section id="rv-consent" class="rv-screen rv-hidden">
      <h2>Согласие на обработку аудио</h2>
      <p class="rv-text">
        Перед первым голосовым разговором — честно, что происходит с аудио:
      </p>
      <ul class="rv-text rv-list">
        <li>Звук с микрофона отправляется на сервер Rui (ai-hub) по защищённому соединению — там его распознают и там же синтезируют ответ. На вашем компьютере ничего не вычисляется локально.</li>
        <li>Аудио хранится только в оперативной памяти сервера на время разговора и не сохраняется на диск.</li>
        <li>Отозвать согласие можно в любой момент: Настройки (⚙) → «Отозвать согласие». После отзыва микрофон выключится, пока вы снова его не подтвердите.</li>
      </ul>
      <label class="rv-checkline">
        <input type="checkbox" id="rv-consent-check" />
        <span>Я согласен(на) на передачу аудио с микрофона серверу Rui для распознавания речи и синтеза ответа</span>
      </label>
      <div class="rv-actions">
        <button id="rv-consent-ok" class="rv-primary" disabled>Начать разговор</button>
      </div>
    </section>

    <section id="rv-token" class="rv-screen rv-hidden">
      <h2>Токен голосового сервера</h2>
      <p class="rv-text">
        Голосовой режим подключается к серверу Rui по токену сервис-аккаунта
        (договорённость 27.12). Вставьте токен — он сохранится в настройках
        приложения и будет использоваться для подключения.
      </p>
      <input type="password" id="rv-token-in" class="rv-input" placeholder="Токен сервис-аккаунта" autocomplete="off" />
      <div class="rv-actions">
        <button id="rv-token-ok" class="rv-primary">Сохранить и подключиться</button>
      </div>
      <p class="rv-muted rv-small">Токен хранится в localStorage приложения — тот же паттерн, что и адрес сервера. Не публикуйте его и не передавайте третьим лицам.</p>
    </section>

    <section id="rv-main" class="rv-screen rv-hidden">
      <div id="rv-banner" class="rv-banner rv-hidden"></div>
      <div id="rv-transcript" class="rv-transcript" aria-live="polite"></div>
      <div id="rv-partial" class="rv-partial rv-hidden"></div>
      <div class="rv-controls">
        <canvas id="rv-indicator" width="72" height="72" aria-hidden="true"></canvas>
        <div class="rv-ctrl-buttons">
          <button id="rv-mute-btn" class="rv-ctrl" title="Выключить/включить микрофон (Ctrl+Space)" aria-label="Микрофон">🎙</button>
          <button id="rv-end-btn" class="rv-primary rv-ctrl-wide" title="Завершить разговор (Esc)">⏹ Завершить разговор</button>
          <select id="rv-voice-select" class="rv-select" title="Голос ассистента" aria-label="Голос ассистента"></select>
        </div>
      </div>
      <p class="rv-muted rv-small rv-hotkeys">Esc — завершить разговор · Ctrl+Space — микрофон вкл/выкл</p>
    </section>

    <section id="rv-settings" class="rv-screen rv-hidden">
      <h2>Настройки голосового режима</h2>
      <label class="rv-field">
        <span>Адрес голосового сервера (WebSocket)</span>
        <input type="text" id="rv-url-in" class="rv-input" placeholder="wss://…/hub/voice/ws" autocomplete="off" />
      </label>
      <label class="rv-field">
        <span>Токен сервис-аккаунта</span>
        <input type="password" id="rv-token-in2" class="rv-input" placeholder="Токен" autocomplete="off" />
      </label>
      <div class="rv-field">
        <span>Согласие на обработку аудио: <b id="rv-consent-state">—</b></span>
        <button id="rv-consent-revoke" class="rv-danger">Отозвать согласие</button>
      </div>
      <div class="rv-actions">
        <button id="rv-settings-save" class="rv-primary">Сохранить и переподключиться</button>
        <button id="rv-settings-back">Назад</button>
      </div>
      <p class="rv-muted rv-small">
        По умолчанию адрес берётся из адреса сервера Rui + /hub/voice/ws.
        Выбор голоса передаётся параметром URL; если серверная сторона пока не
        поддерживает выбор голоса — используется голос по умолчанию.
      </p>
    </section>
  </div>
</div>
`;

function buildOverlay() {
  if (V.built) return;
  const holder = document.createElement("div");
  holder.innerHTML = OVERLAY_HTML;
  const overlay = holder.firstElementChild;
  document.body.appendChild(overlay);
  V.built = true;
  V.el.overlay = overlay;
  [
    "rv-dot", "rv-status", "rv-rtt", "rv-consent", "rv-consent-check", "rv-consent-ok",
    "rv-token", "rv-token-in", "rv-token-ok", "rv-main", "rv-banner", "rv-transcript",
    "rv-partial", "rv-indicator", "rv-mute-btn", "rv-end-btn", "rv-voice-select",
    "rv-settings", "rv-url-in", "rv-token-in2", "rv-consent-state", "rv-consent-revoke",
    "rv-settings-save", "rv-settings-back", "rv-settings-btn", "rv-close-btn",
  ].forEach((id) => {
    V.el[id] = $(id);
  });
  wireEvents();
}

function showScreen(name) {
  // name: "consent" | "token" | "main" | "settings" | null (ничего)
  ["rv-consent", "rv-token", "rv-main", "rv-settings"].forEach((id) => {
    V.el[id].classList.toggle("rv-hidden", id !== name);
  });
}

// ---------------------------------------------------------------------------
// Статус-машина → UI
// ---------------------------------------------------------------------------

const STATUS_TEXT = {
  idle: "Готов к разговору",
  connecting: "Подключение к серверу голоса…",
  auth: "Проверяю токен…",
  listening: "Слушаю…",
  thinking: "Думаю…",
  speaking: "Говорит…",
  interrupted: "Прервано",
  error: "Ошибка",
};

const DOT_CLASS = {
  idle: "rv-dot-idle",
  connecting: "rv-dot-warn",
  auth: "rv-dot-warn",
  listening: "rv-dot-listen",
  thinking: "rv-dot-think",
  speaking: "rv-dot-speak",
  interrupted: "rv-dot-think",
  error: "rv-dot-error",
};

function renderStatus(extra) {
  const st = V.machine.state;
  V.el["rv-status"].textContent = extra || STATUS_TEXT[st] || st;
  V.el["rv-dot"].className = "rv-dot " + (DOT_CLASS[st] || "rv-dot-idle");
  // Прогресс фраз в состоянии speaking. При totalSentences === -1/отсутствии
  // (стриминг, отклонение контракта 467480b) formatSpeakingProgress честно
  // отдаёт «фраза N» БЕЗ знаменателя — не «фраза 2 из -1» и не пустоту.
  if (st === "speaking" && !extra) {
    const frag = formatSpeakingProgress(V.planner.progress());
    if (frag) {
      V.el["rv-status"].textContent = STATUS_TEXT.speaking + " · " + frag;
    }
  }
  // RTT
  V.el["rv-rtt"].textContent = V.rtt != null ? V.rtt + " мс" : "";
  renderButtons();
}

function renderButtons() {
  const ended = V.ended;
  V.el["rv-end-btn"].textContent = ended ? "🎙 Начать разговор" : "⏹ Завершить разговор";
  V.el["rv-end-btn"].classList.toggle("rv-primary", true);
  V.el["rv-mute-btn"].textContent = V.muted ? "🔇" : "🎙";
  V.el["rv-mute-btn"].classList.toggle("rv-muted-btn", V.muted);
  V.el["rv-mute-btn"].disabled = ended || !!V.micError;
}

function showBanner(text, kind) {
  const b = V.el["rv-banner"];
  if (!text) {
    b.classList.add("rv-hidden");
    b.textContent = "";
    return;
  }
  b.textContent = text;
  b.className = "rv-banner " + (kind === "ok" ? "rv-banner-ok" : "rv-banner-err");
}

// ---------------------------------------------------------------------------
// Транскрипт
// ---------------------------------------------------------------------------

function addBubble(role, text, opts) {
  const o = opts || {};
  const area = V.el["rv-transcript"];
  const div = document.createElement("div");
  div.className = "rv-bubble " + (role === "user" ? "rv-bubble-user" : "rv-bubble-assistant") + (o.muted ? " rv-bubble-muted" : "");
  const head = document.createElement("div");
  head.className = "rv-bhead";
  head.textContent = (role === "user" ? "Вы" : "Rui") + " · " + (o.time || nowHms());
  const body = document.createElement("div");
  body.className = "rv-btext";
  body.textContent = text; // textContent — без innerHTML, XSS-безопасно
  div.appendChild(head);
  div.appendChild(body);
  area.appendChild(div);
  area.scrollTop = area.scrollHeight;
  return body;
}

function ensureAssistantBubble() {
  if (!V.assistantBubbleOpen) {
    V.assistantBody = addBubble("assistant", "");
    V.assistantBubbleOpen = true;
  }
  return V.assistantBody;
}

function closeAssistantTurn() {
  V.assistantBubbleOpen = false;
  V.assistantBody = null;
}

// ---------------------------------------------------------------------------
// WebSocket: подключение, auth, reconnect
// ---------------------------------------------------------------------------

function beginConnect() {
  if (V.ws) return; // уже подключаемся/подключены
  const r = V.machine.state === "error" ? V.machine.send("retry") : V.machine.send("start");
  if (!r.ok) return;
  V.ended = false;
  V.seq = 0;
  V.carry = null;
  V.serverCurrentUtterance = null;
  V.serverSentenceTotal = 0;
  V.serverSentenceDone = 0;
  closeAssistantTurn();
  V.el["rv-partial"].classList.add("rv-hidden");
  showScreen("main");
  renderStatus();
  openSocket();
}

function openSocket() {
  const url = getVoiceUrl();
  let ws;
  try {
    ws = new WebSocket(url);
  } catch (e) {
    onSocketFail(e);
    return;
  }
  V.ws = ws;
  V.authTimer = setTimeout(() => {
    if (V.ws === ws && (V.machine.state === "connecting" || V.machine.state === "auth")) {
      try {
        ws.close();
      } catch (_) {}
      onSocketFail(new Error("таймаут подключения к серверу голоса"));
    }
  }, AUTH_TIMEOUT_MS);
  ws.onopen = () => {
    clearTimeout(V.authTimer);
    if (V.ws !== ws) return;
    V.machine.send("ws_open");
    renderStatus();
    sendJson({ type: "auth", token: getToken() });
  };
  ws.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch (_) {
      return; // не JSON — игнорируем честно (сервер может слать служебный мусор)
    }
    handleMessage(msg);
  };
  ws.onerror = () => {
    /* детали придёт в onclose */
  };
  ws.onclose = () => {
    clearTimeout(V.authTimer);
    if (V.ws !== ws) return;
    V.ws = null;
    onSocketClosed();
  };
}

function onSocketFail(err) {
  V.machine.send("fail");
  V.ws = null;
  scheduleReconnect("Сервер голоса недоступен" + (err && err.message ? ": " + err.message : ""));
}

function onSocketClosed() {
  stopPing();
  if (V.intentionalClose) {
    V.machine.send("stop");
    renderStatus();
    return;
  }
  V.machine.send("fail");
  scheduleReconnect("Сервер голоса недоступен. Переподключение…");
}

function scheduleReconnect(reason) {
  if (!V.overlayOpen) return;
  const delay = backoffDelay(V.attempt);
  V.attempt += 1;
  renderStatus(reason + " Повтор через " + Math.round(delay / 1000) + " с…");
  showBanner(reason + " Приложение продолжит работу; повторим автоматически.", "err");
  clearTimeout(V.reconnectTimer);
  V.reconnectTimer = setTimeout(() => {
    if (!V.overlayOpen || V.ws) return;
    beginConnect();
  }, delay);
}

function stopPing() {
  clearInterval(V.pingTimer);
  V.pingTimer = null;
}

function startPing() {
  stopPing();
  V.pingTimer = setInterval(() => sendJson({ type: "ping", t: Date.now() }), PING_MS);
}

// ---------------------------------------------------------------------------
// Приём сообщений сервера
// ---------------------------------------------------------------------------

function handleMessage(msg) {
  switch (msg.type) {
    case "ready": {
      clearTimeout(V.authTimer);
      V.ttsSampleRate = msg.ttsSampleRate || 22050;
      V.voices = Array.isArray(msg.voices) ? msg.voices : [];
      V.rtt = null;
      V.attempt = 0; // успешное подключение — backoff сбрасывается
      V.machine.send("ready");
      renderVoices();
      startPing();
      showBanner(null);
      renderStatus();
      startMic();
      break;
    }
    case "pong": {
      if (msg.t) V.rtt = Math.max(0, Date.now() - msg.t);
      renderStatus();
      break;
    }
    case "stt_partial": {
      const p = V.el["rv-partial"];
      if (msg.text) {
        p.textContent = "Вы (говорите): " + msg.text;
        p.classList.remove("rv-hidden");
      } else {
        p.classList.add("rv-hidden");
      }
      V.machine.send("stt_partial");
      break;
    }
    case "stt_final": {
      V.el["rv-partial"].classList.add("rv-hidden");
      const text = (msg.text || "").trim();
      if (text) {
        addBubble("user", text);
      } else {
        addBubble("user", "— (сервер не распознал речь)", { muted: true });
      }
      closeAssistantTurn();
      V.machine.send("stt_final");
      renderStatus();
      break;
    }
    case "assistant_delta": {
      const body = ensureAssistantBubble();
      body.textContent += msg.text || "";
      V.el["rv-transcript"].scrollTop = V.el["rv-transcript"].scrollHeight;
      V.machine.send("assistant_delta");
      renderStatus();
      break;
    }
    case "tts_begin": {
      V.serverCurrentUtterance = msg.utteranceId || null;
      // Отклонение контракта 467480b: при стриминге totalSentences приходит как
      // -1 (итог LLM-стрима неизвестен до конца). Отсутствующее значение тоже
      // считаем неизвестным (-1), а не нулём — ноль означал бы «фраз нет».
      const ts = msg.totalSentences;
      V.serverSentenceTotal = typeof ts === "number" && ts >= 0 ? ts : -1;
      V.serverSentenceDone = 0;
      if (msg.utteranceId) V.planner.setTotal(msg.utteranceId, V.serverSentenceTotal);
      V.machine.send("tts_begin");
      renderStatus();
      break;
    }
    case "tts_chunk": {
      let pcm;
      try {
        pcm = base64ToPcm16(msg.pcm);
      } catch (_) {
        showBanner("Получен повреждённый аудио-чанк — пропущен.", "err");
        break;
      }
      const r = V.planner.enqueue({
        utteranceId: msg.utteranceId,
        sentenceIndex: msg.sentenceIndex | 0,
        pcm,
      });
      if (r.skipped) break; // устаревший чанк — честно пропускаем
      V.machine.send("tts_chunk");
      if (!V.currentSource) playNext();
      renderStatus();
      break;
    }
    case "tts_end": {
      V.serverSentenceDone += 1;
      V.machine.send("tts_end");
      maybeFinishSpeaking();
      renderStatus();
      break;
    }
    case "interrupted": {
      // Сервер подтвердил, что разговор прерван (наш interrupt или его собственный VAD).
      stopPlayback(true);
      if (V.machine.state === "speaking" || V.machine.state === "thinking") {
        V.machine.send("user_interrupt");
        V.machine.send("tts_cleared");
      }
      renderStatus("Прервано");
      break;
    }
    case "error": {
      const text = serverErrorText(msg.code, msg.message);
      V.machine.send("fail");
      showBanner(text, "err");
      renderStatus("Ошибка голосового сервера");
      if (msg.code === "auth") {
        // Не авто-переподключаемся с тем же токеном — покажем экран ввода.
        stopPing();
        showScreen("token");
      } else if (msg.code === "consent_required") {
        stopPing();
        showScreen("consent");
      } else {
        scheduleReconnect(text);
      }
      break;
    }
    default: {
      // Неизвестный тип — не роняем UI; сервер может расширять протокол.
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Микрофон: getUserMedia → AudioWorklet (или ScriptProcessor fallback)
// ---------------------------------------------------------------------------

async function startMic() {
  if (V.micStream) return; // уже захвачен
  V.micError = null;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    V.micError = "Микрофон недоступен: getUserMedia не поддерживается этим окружением.";
    showBanner(V.micError + " Разговор невозможен, но окно остаётся открытым (режим только чтение).", "err");
    renderStatus("Микрофон недоступен");
    renderButtons();
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    const name = e && e.name ? e.name : "";
    V.micError =
      name === "NotAllowedError"
        ? "Микрофон недоступен: разрешение не дано. Разрешите доступ в настройках сайта/приложения и повторите."
        : name === "NotFoundError"
          ? "Микрофон недоступен: устройство не найдено."
          : "Микрофон недоступен: " + (e && e.message ? e.message : "неизвестная ошибка") + " Разговор невозможен, но окно остаётся открытым (режим только чтение).";
    showBanner(V.micError, "err");
    renderStatus("Микрофон недоступен");
    renderButtons();
    return;
  }
  V.micStream = stream;
  const AC = window.AudioContext || window.webkitAudioContext;
  V.micCtx = new AC();
  if (V.micCtx.state === "suspended") {
    try {
      await V.micCtx.resume();
    } catch (_) {}
  }
  V.micSource = V.micCtx.createMediaStreamSource(stream);
  // Пробуем AudioWorklet; при неудаче — честный fallback на ScriptProcessor.
  try {
    await V.micCtx.audioWorklet.addModule(workletUrl());
    V.workletNode = new AudioWorkletNode(V.micCtx, "rui-pcm-processor");
    V.workletNode.port.onmessage = (e) => onAudioChunk(e.data);
    V.micSource.connect(V.workletNode);
    V.captureMode = "worklet";
  } catch (err) {
    // ScriptProcessorNode — deprecated, но работает всегда. Подключаем через
    // нулевой гейн к destination: без подключения процессор в Chromium не
    // получает кадров, а прямой выход дал бы эхо/фидбек.
    V.scriptNode = V.micCtx.createScriptProcessor(4096, 1, 1);
    V.scriptNode.onaudioprocess = (e) => onAudioChunk(e.inputBuffer.getChannelData(0));
    const zero = V.micCtx.createGain();
    zero.gain.value = 0;
    V.micSource.connect(V.scriptNode);
    V.scriptNode.connect(zero);
    zero.connect(V.micCtx.destination);
    V.captureMode = "script";
    showBanner("AudioWorklet не доступен в этом окружении — микрофон захватывается устаревшим ScriptProcessor (возможны щелчки под нагрузкой).", "err");
  }
  renderStatus();
}

function stopMic() {
  if (V.micStream) {
    V.micStream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch (_) {}
    });
    V.micStream = null;
  }
  if (V.workletNode) {
    try {
      V.workletNode.port.onmessage = null;
      V.workletNode.disconnect();
    } catch (_) {}
    V.workletNode = null;
  }
  if (V.scriptNode) {
    try {
      V.scriptNode.onaudioprocess = null;
      V.scriptNode.disconnect();
    } catch (_) {}
    V.scriptNode = null;
  }
  if (V.micSource) {
    try {
      V.micSource.disconnect();
    } catch (_) {}
    V.micSource = null;
  }
  if (V.micCtx) {
    try {
      V.micCtx.close();
    } catch (_) {}
    V.micCtx = null;
  }
  V.captureMode = null;
}

/**
 * Кадр от микрофона (Float32, частота V.micCtx.sampleRate — обычно 48000).
 * Конвейер: индикатор → PCM16 → ресемпл 16k → VAD → чанки ~0.5 с → WS.
 */
function onAudioChunk(f32) {
  if (!V.overlayOpen || V.ended) return;
  // Индикатор записи (дёшево: RMS кадра).
  let sum = 0;
  for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
  const rms = Math.sqrt(sum / Math.max(1, f32.length));
  V.indicatorLevel = Math.max(rms, V.indicatorLevel * 0.85);
  if (V.muted) return; // mute: не считаем VAD и не шлём
  if (!V.micCtx) return;
  const pcm16 = float32ToInt16(f32);
  const pcm16k = resamplePcm16(pcm16, V.micCtx.sampleRate, MIC_RATE);
  const events = V.vad.feed(pcm16k);
  for (const ev of events) {
    if (ev.type === "speech_start") {
      // Голос пользователя во время воспроизведения → interrupt (как у JPT-режима).
      if (V.machine.state === "speaking" || V.currentSource || V.planner.pendingCount() > 0) {
        doInterrupt();
      }
    } else if (ev.type === "utterance_end" && ev.kept) {
      sendJson({ type: "utterance_end", seq: V.seq });
    }
    // ev.kept === false — короткая реплика отброшена честно: utterance_end не шлём,
    // сервер продолжает слушать (чих/кашель не обрывает сессию).
  }
  const r = splitChunks(pcm16k, CHUNK_SAMPLES, V.carry);
  V.carry = r.carry;
  for (const ch of r.chunks) {
    sendJson({ type: "audio", seq: V.seq++, pcm: pcm16ToBase64(ch) });
  }
}

// ---------------------------------------------------------------------------
// TTS-плеер: последовательное воспроизведение PCM16 22050 через AudioContext
// ---------------------------------------------------------------------------

function ensurePlayerCtx() {
  if (V.playerCtx) return V.playerCtx;
  const AC = window.AudioContext || window.webkitAudioContext;
  try {
    // Пробуем контекст ровно с частотой TTS — без ресемпла на лету.
    V.playerCtx = new AC({ sampleRate: V.ttsSampleRate });
  } catch (_) {
    // Не все устройства дают произвольную частоту — честно ресемплим в default.
    V.playerCtx = new AC();
  }
  return V.playerCtx;
}

function playNext() {
  if (V.ended) return;
  const item = V.planner.next();
  if (!item) {
    V.currentSource = null;
    maybeFinishSpeaking();
    renderStatus();
    return;
  }
  const ctx = ensurePlayerCtx();
  if (ctx.state === "suspended") {
    ctx.resume().catch(() => {});
  }
  let pcm = item.pcm;
  if (ctx.sampleRate !== V.ttsSampleRate) {
    pcm = resamplePcm16(pcm, V.ttsSampleRate, ctx.sampleRate);
  }
  const buf = ctx.createBuffer(1, Math.max(1, pcm.length), ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) data[i] = pcm[i] / 32768;
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  let done = false;
  src.onended = () => {
    if (done) return;
    done = true;
    V.planner.onEnded();
    if (V.currentSource === src) V.currentSource = null;
    playNext();
  };
  V.currentSource = src;
  try {
    src.start();
  } catch (_) {
    // Контекст мог закрыться между проверкой и start — не роняем очередь.
    V.planner.onEnded();
    V.currentSource = null;
  }
}

function stopPlayback(clearQueue) {
  if (V.currentSource) {
    const src = V.currentSource;
    V.currentSource = null;
    try {
      src.onended = null; // не даём onended двинуть очередь после принудительной остановки
      src.stop();
    } catch (_) {}
  }
  if (clearQueue) {
    V.planner.interrupt();
  }
}

/**
 * Завершать ли состояние speaking: очередь пуста, звук не играет, и реплика
 * закончена. Два режима:
 *  - итог известен (totalSentences >= 0): ждём, пока сервер досчитает все фразы;
 *  - итог неизвестен (-1, стриминг 467480b): честный фолбэк — как только хотя
 *    бы одна фраза завершена и очередь опустела, считаем реплику законченной.
 *    Если сервер пришлёт новые чанки — состояние само вернётся в speaking
 *    (tts_begin/tts_chunk из listening разрешены стейт-машиной).
 */
function maybeFinishSpeaking() {
  if (V.machine.state !== "speaking") return;
  if (V.currentSource || V.planner.pendingCount() > 0) return;
  if (V.serverSentenceTotal >= 0) {
    if (V.serverSentenceDone >= V.serverSentenceTotal) {
      V.machine.send("tts_all_end");
    }
  } else if (V.serverSentenceDone > 0) {
    V.machine.send("tts_all_end");
  }
}

function doInterrupt() {
  sendJson({ type: "interrupt" });
  stopPlayback(true);
  if (V.machine.state === "speaking" || V.machine.state === "thinking") {
    V.machine.send("user_interrupt");
    V.machine.send("tts_cleared");
  }
  renderStatus("Прервано — слушаю…");
}

// ---------------------------------------------------------------------------
// Голоса, mute, завершение, закрытие
// ---------------------------------------------------------------------------

function renderVoices() {
  const sel = V.el["rv-voice-select"];
  sel.innerHTML = "";
  const saved = localStorage.getItem(LS_VOICE) || "";
  // Celebrity-голоса сервер не отдаёт (контракт 27.12) — показываем всё, что пришёл ready.voices.
  for (const v of V.voices) {
    if (!v || !v.id) continue;
    const opt = document.createElement("option");
    opt.value = v.id;
    let label = v.id;
    if (v.license) label += " · " + v.license;
    opt.textContent = label;
    const tips = [];
    if (v.provenance) tips.push("происхождение: " + v.provenance);
    if (v.consentRequired) tips.push("требует согласия");
    if (v.installed === false) tips.push("не установлен на сервере");
    if (tips.length) opt.title = tips.join("; ");
    if (v.id === saved) opt.selected = true;
    sel.appendChild(opt);
  }
  if (!V.voices.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "голоса не получены";
    opt.disabled = true;
    sel.appendChild(opt);
  }
}

function toggleMute() {
  if (V.ended) return;
  V.muted = !V.muted;
  if (V.muted) {
    V.vad.reset();
    V.carry = null;
  }
  renderButtons();
  renderStatus(V.muted ? "Микрофон выключен" : null);
}

function endConversation() {
  V.intentionalClose = true;
  clearTimeout(V.reconnectTimer);
  stopPlayback(true);
  stopMic();
  stopPing();
  if (V.ws) {
    try {
      V.ws.close();
    } catch (_) {}
    V.ws = null;
  }
  if (V.playerCtx) {
    try {
      V.playerCtx.close();
    } catch (_) {}
    V.playerCtx = null;
  }
  V.machine.send("stop");
  V.ended = true;
  V.muted = false;
  V.seq = 0;
  V.carry = null;
  V.vad.reset();
  V.planner.reset();
  closeAssistantTurn();
  V.el["rv-partial"].classList.add("rv-hidden");
  showBanner(null);
  renderStatus("Разговор завершён");
  V.intentionalClose = false;
}

function open() {
  buildOverlay();
  V.overlayOpen = true;
  V.el.overlay.classList.remove("rv-hidden");
  document.addEventListener("keydown", onKeyDown, true);
  startIndicator();
  if (!hasConsent()) {
    showScreen("consent");
    V.el["rv-consent-check"].checked = false;
    V.el["rv-consent-ok"].disabled = true;
    return;
  }
  if (!getToken()) {
    showScreen("token");
    return;
  }
  // Согласие и токен есть — сразу подключаемся и начинаем слушать.
  showScreen("main");
  beginConnect();
}

function close() {
  if (!V.overlayOpen) return;
  endConversation();
  V.overlayOpen = false;
  V.el.overlay.classList.add("rv-hidden");
  document.removeEventListener("keydown", onKeyDown, true);
  cancelAnimationFrame(V.indicatorRaf);
}

// ---------------------------------------------------------------------------
// Индикатор записи (орб на canvas — дёшево, без библиотек)
// ---------------------------------------------------------------------------

function startIndicator() {
  cancelAnimationFrame(V.indicatorRaf);
  const canvas = V.el["rv-indicator"];
  const g = canvas.getContext("2d");
  const draw = () => {
    if (!V.overlayOpen) return;
    const w = canvas.width;
    const h = canvas.height;
    g.clearRect(0, 0, w, h);
    const cx = w / 2;
    const cy = h / 2;
    const st = V.machine.state;
    let color = "#9aa0a6";
    if (st === "listening") color = "#2f81f7";
    else if (st === "thinking") color = "#d29922";
    else if (st === "speaking") color = "#3fb950";
    else if (st === "interrupted") color = "#d29922";
    else if (st === "error") color = "#f85149";
    if (V.muted) color = "#6e767d";
    const level = V.muted || V.ended ? 0 : Math.min(1, V.indicatorLevel * 4);
    const baseR = 14;
    const r = baseR + level * 12;
    // Свечение
    g.beginPath();
    g.arc(cx, cy, r + 6, 0, Math.PI * 2);
    g.fillStyle = color + "33";
    g.fill();
    // Орб
    g.beginPath();
    g.arc(cx, cy, r, 0, Math.PI * 2);
    g.fillStyle = color;
    g.fill();
    // Волна вокруг (дёшево: 24 точки, амплитуда от уровня)
    g.beginPath();
    const pts = 24;
    for (let i = 0; i <= pts; i++) {
      const a = (i / pts) * Math.PI * 2;
      const wob = 1 + level * 0.35 * Math.sin(a * 3 + Date.now() / 180);
      const rr = (r + 8) * wob;
      const x = cx + Math.cos(a) * rr;
      const y = cy + Math.sin(a) * rr;
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.closePath();
    g.strokeStyle = color + "66";
    g.lineWidth = 1.5;
    g.stroke();
    V.indicatorLevel *= 0.92; // затухание между кадрами аудио
    V.indicatorRaf = requestAnimationFrame(draw);
  };
  V.indicatorRaf = requestAnimationFrame(draw);
}

// ---------------------------------------------------------------------------
// Горячие клавиши и события UI
// ---------------------------------------------------------------------------

function onKeyDown(e) {
  if (!V.overlayOpen) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    if (!V.ended) {
      endConversation();
    } else {
      close();
    }
    return;
  }
  if (e.code === "Space" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    e.stopPropagation();
    toggleMute();
  }
}

function wireEvents() {
  // Согласие
  V.el["rv-consent-check"].addEventListener("change", (e) => {
    V.el["rv-consent-ok"].disabled = !e.target.checked;
  });
  V.el["rv-consent-ok"].addEventListener("click", () => {
    if (!V.el["rv-consent-check"].checked) return; // повторный клик без чекбокса — ничего
    localStorage.setItem(LS_CONSENT, "1");
    if (!getToken()) {
      showScreen("token");
      return;
    }
    showScreen("main");
    beginConnect();
  });
  // Токен
  V.el["rv-token-ok"].addEventListener("click", () => {
    const t = V.el["rv-token-in"].value.trim();
    if (!t) {
      showBanner("Вставьте токен — пустое значение не сохраняется.", "err");
      return;
    }
    localStorage.setItem(LS_TOKEN, t);
    V.el["rv-token-in"].value = "";
    showScreen("main");
    beginConnect();
  });
  // Управление разговором
  V.el["rv-end-btn"].addEventListener("click", () => {
    if (V.ended) beginConnect();
    else endConversation();
  });
  V.el["rv-mute-btn"].addEventListener("click", toggleMute);
  V.el["rv-close-btn"].addEventListener("click", close);
  V.el["rv-voice-select"].addEventListener("change", (e) => {
    localStorage.setItem(LS_VOICE, e.target.value);
    // Смена голоса — переподключение с новым параметром URL (в контракте нет
    // runtime-сообщения смены голоса; честный путь — новое соединение).
    if (!V.ended) {
      endConversation();
      beginConnect();
    }
  });
  // Настройки
  V.el["rv-settings-btn"].addEventListener("click", () => {
    V.el["rv-url-in"].value = localStorage.getItem(LS_URL) || "";
    V.el["rv-token-in2"].value = getToken();
    V.el["rv-consent-state"].textContent = hasConsent() ? "дано" : "не дано";
    showScreen("settings");
  });
  V.el["rv-settings-back"].addEventListener("click", () => {
    showScreen("main");
  });
  V.el["rv-settings-save"].addEventListener("click", () => {
    const url = V.el["rv-url-in"].value.trim();
    const token = V.el["rv-token-in2"].value.trim();
    if (url) localStorage.setItem(LS_URL, url);
    else localStorage.removeItem(LS_URL);
    if (token) localStorage.setItem(LS_TOKEN, token);
    showScreen("main");
    if (!V.ended) endConversation();
    beginConnect();
  });
  V.el["rv-consent-revoke"].addEventListener("click", () => {
    localStorage.removeItem(LS_CONSENT);
    V.el["rv-consent-state"].textContent = "не дано";
    if (!V.ended) endConversation();
    showScreen("consent");
  });
}

// ---------------------------------------------------------------------------
// Публичный API для hands.html
// ---------------------------------------------------------------------------

window.__RUI_VOICE__ = {
  open,
  close,
  toggleMute,
  /** Диагностика для отладки: текущее состояние и режим захвата. */
  debug: () => ({
    state: V.machine.state,
    captureMode: V.captureMode,
    micError: V.micError,
    voices: V.voices.length,
    rtt: V.rtt,
  }),
};