// voice-logic.mjs — чистая логика голосового режима P4 (Rui Desktop).
//
// БЕЗ DOM, БЕЗ WebSocket, БЕЗ AudioContext, БЕЗ localStorage — только чистые
// функции и классы над массивами чисел. Это позволяет покрывать всю нетривиальную
// логику юнит-тестами (test/voice-logic.mjs), которые гоняются и на сервере
// (node22), и на ПК (bundled node), без браузера и без сборки Tauri.
//
// ui/voice.js — тонкая браузерная обёртка: WS-клиент, getUserMedia, AudioContext,
// DOM. Вся проверяемая логика (ресемпл, VAD, очередь плеера, стейт-машина разговора,
// backoff, base64 PCM16) живёт здесь.
//
// Протокол: WebSocket /hub/voice/ws (контракт зафиксирован 27.12, серверная
// сторона пишет по нему же). См. docs/Голосовой режим P4.md.

// ---------------------------------------------------------------------------
// 1. Ресемпл PCM16 (линейная интерполяция)
// ---------------------------------------------------------------------------

/**
 * Ресемпл PCM16 mono из одного sampleRate в другой линейной интерполяцией.
 * Дёшево по CPU (без FFT/окон), достаточно для речи 48k→16k и 22050→48k.
 *
 * @param {ArrayLike<number>} input  входные отсчёты PCM16 (любые целые, приводятся к Int16)
 * @param {number} fromRate          исходная частота (Гц)
 * @param {number} toRate            целевая частота (Гц)
 * @returns {Int16Array}
 */
export function resamplePcm16(input, fromRate, toRate) {
  if (!Number.isFinite(fromRate) || fromRate <= 0) throw new Error("resample: fromRate должен быть положительным числом");
  if (!Number.isFinite(toRate) || toRate <= 0) throw new Error("resample: toRate должен быть положительным числом");
  const n = input ? input.length : 0;
  if (n === 0) return new Int16Array(0);
  if (fromRate === toRate) return Int16Array.from(input);

  // Длина выхода: округление отношения частот (480 отсчётов 48k → 160 при 16k).
  const outLen = Math.max(1, Math.round((n * toRate) / fromRate));
  const out = new Int16Array(outLen);
  const ratio = fromRate / toRate; // сколько входных отсчётов на один выходной
  const last = n - 1;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, last);
    const frac = pos - i0;
    const a = input[i0];
    const b = input[i1];
    // Линейная интерполяция; на границах frac=0, т.е. крайние точки сохраняются точно.
    out[i] = Math.round(a + (b - a) * frac);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. Base64 для PCM16 (чистый, без atob/Buffer — работает и в браузере, и в node)
// ---------------------------------------------------------------------------

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Кодирование Uint8Array в base64 (без переносов строк).
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  let out = "";
  const n = bytes.length;
  let i = 0;
  for (; i + 2 < n; i += 3) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64_CHARS[(v >> 18) & 63] + B64_CHARS[(v >> 12) & 63] + B64_CHARS[(v >> 6) & 63] + B64_CHARS[v & 63];
  }
  const rem = n - i;
  if (rem === 1) {
    const v = bytes[i] << 16;
    out += B64_CHARS[(v >> 18) & 63] + B64_CHARS[(v >> 12) & 63] + "==";
  } else if (rem === 2) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64_CHARS[(v >> 18) & 63] + B64_CHARS[(v >> 12) & 63] + B64_CHARS[(v >> 6) & 63] + "=";
  }
  return out;
}

/**
 * декодирование base64 в Uint8Array. Битая строка → честная ошибка (не молчаливый мусор).
 * @param {string} str
 * @returns {Uint8Array}
 */
export function base64ToBytes(str) {
  if (typeof str !== "string") throw new Error("base64: ожидается строка");
  const clean = str.replace(/[\r\n\t ]/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new Error("base64: недопустимые символы");
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const body = clean.slice(0, clean.length - pad);
  const outLen = Math.floor((body.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let acc = 0;
  let accBits = 0;
  let o = 0;
  for (let i = 0; i < body.length; i++) {
    const v = B64_CHARS.indexOf(body[i]);
    if (v < 0) throw new Error("base64: недопустимый символ на позиции " + i);
    acc = (acc << 6) | v;
    accBits += 6;
    if (accBits >= 8) {
      accBits -= 8;
      out[o++] = (acc >> accBits) & 0xff;
    }
  }
  return out;
}

/**
 * Int16Array (PCM16, little-endian) → base64.
 * @param {Int16Array} pcm
 * @returns {string}
 */
export function pcm16ToBase64(pcm) {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length * 2);
  return bytesToBase64(bytes);
}

/**
 * base64 → Int16Array (PCM16, little-endian).
 * @param {string} str
 * @returns {Int16Array}
 */
export function base64ToPcm16(str) {
  const bytes = base64ToBytes(str);
  if (bytes.length % 2 !== 0) throw new Error("base64ToPcm16: длина не кратна 2 байтам");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const out = new Int16Array(bytes.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

// ---------------------------------------------------------------------------
// 3. VAD — энергетическая машина состояний (RMS-гистерезис)
// ---------------------------------------------------------------------------

/**
 * Энергетический VAD с гистерезисом порогов и паузой 0.6 с.
 *
 * Состояния: "silence" (тишина) → "speech" (речь) → при паузе ≥ pauseMs
 * выдаёт utterance_end. Гистерезис: в речь входим по верхнему порогу
 * (speechThreshold), остаёмся в речи, пока RMS > silenceThreshold (нижний);
 * это отсекает щелчки и фоновый шум от настоящей речи.
 *
 * Короткие реплики (< minUtteranceMs) помечаются kept=false — обёртка (voice.js)
 * их НЕ отправляет на сервер как utterance_end (чихнул/кашлянул — сервер
 * продолжает слушать). Длительность реплики — по кадрам реальной речи
 * (rms > silenceThreshold): хвостовая пауза и паузы между слогами не входят,
 * поэтому короткий звук с долгим молчанием после него честно отбрасывается.
 *
 * Кадры фиксированной длины (frameSize отсчётов); неполный хвост копится
 * внутри и обрабатывается по мере накопления — feed() можно звать чем угодно.
 */
export class VadMachine {
  /**
   * @param {object} [opts]
   * @param {number} [opts.sampleRate=16000]   частота входных отсчётов
   * @param {number} [opts.frameSize=512]      размер кадра в отсчётах (512 @16k = 32 мс)
   * @param {number} [opts.speechThreshold=0.02]  верхний RMS-порог входа в речь (линейный, 0..1)
   * @param {number} [opts.silenceThreshold=0.01] нижний RMS-порог выхода из речи
   * @param {number} [opts.pauseMs=600]        пауза до utterance_end
   * @param {number} [opts.minUtteranceMs=300] минимальная длительность реплики
   */
  constructor(opts = {}) {
    this.sampleRate = opts.sampleRate || 16000;
    this.frameSize = opts.frameSize || 512;
    this.speechThreshold = opts.speechThreshold != null ? opts.speechThreshold : 0.02;
    this.silenceThreshold = opts.silenceThreshold != null ? opts.silenceThreshold : 0.01;
    this.pauseMs = opts.pauseMs != null ? opts.pauseMs : 600;
    this.minUtteranceMs = opts.minUtteranceMs != null ? opts.minUtteranceMs : 300;
    if (this.silenceThreshold > this.speechThreshold) {
      throw new Error("Vad: silenceThreshold не может быть больше speechThreshold");
    }
    this.pauseSamples = Math.round((this.pauseMs * this.sampleRate) / 1000);
    this.minSamples = Math.round((this.minUtteranceMs * this.sampleRate) / 1000);
    this.reset();
  }

  reset() {
    this.state = "silence";
    this.utteranceSamples = 0; // длительность текущей реплики
    this.silenceRunSamples = 0; // подряд идущая тишина внутри реплики
    this.pending = []; // неполный хвост кадра
    this.lastRms = 0;
  }

  /** RMS кадра PCM16, нормированный в диапазон 0..1. */
  frameRms(frame) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) {
      const v = frame[i] / 32768;
      sum += v * v;
    }
    return Math.sqrt(sum / frame.length);
  }

  /**
   * Скормить отсчёты PCM16 (любой длины). Возвращает список событий:
   *   {type:"speech_start"}
   *   {type:"utterance_end", durationMs, kept}
   * @param {ArrayLike<number>} pcm
   * @returns {Array<object>}
   */
  feed(pcm) {
    const events = [];
    if (!pcm || pcm.length === 0) return events;
    for (let i = 0; i < pcm.length; i++) this.pending.push(pcm[i]);
    while (this.pending.length >= this.frameSize) {
      const frame = this.pending.splice(0, this.frameSize);
      this._step(frame, events);
    }
    return events;
  }

  _step(frame, events) {
    const rms = this.frameRms(frame);
    this.lastRms = rms;
    if (this.state === "silence") {
      if (rms > this.speechThreshold) {
        this.state = "speech";
        this.utteranceSamples = frame.length;
        this.silenceRunSamples = 0;
        events.push({ type: "speech_start" });
      }
      return;
    }
    // state === "speech"
    // Длительность реплики считаем по кадрам РЕАЛЬНОЙ речи (rms > silenceThreshold):
    // хвостовая пауза и паузы между слогами в неё не входят — иначе чих после
    // короткого звука растягивал бы «реплику» и ломал порог minUtteranceMs.
    if (rms > this.silenceThreshold) {
      this.utteranceSamples += frame.length;
      this.silenceRunSamples = 0;
    } else {
      this.silenceRunSamples += frame.length;
      if (this.silenceRunSamples >= this.pauseSamples) {
        const durationMs = Math.round((this.utteranceSamples * 1000) / this.sampleRate);
        const kept = this.utteranceSamples >= this.minSamples;
        events.push({ type: "utterance_end", durationMs, kept });
        this.reset();
      }
    }
  }

  /** Идёт ли сейчас речь (для UI-индикатора и логики interrupt). */
  isSpeaking() {
    return this.state === "speech";
  }
}

// ---------------------------------------------------------------------------
// 4. Плеер-планировщик TTS (последовательная очередь + interrupt-очистка)
// ---------------------------------------------------------------------------

/**
 * Чистый планировщик очереди TTS-чанков. Сам звук не играет — voice.js
 * берёт next() и ставит AudioBufferSourceNode; планировщик ведёт учёт
 * порядка, пропуск устаревших чанков, interrupt-очистку и прогресс фраз.
 *
 * Правила:
 *  - чанки одной реплики играются строго по порядку поступления;
 *  - чанк с sentenceIndex <= уже игравшегося в ЭТОЙ ЖЕ реплике — устаревший,
 *    пропускается (защита от гонок после interrupt/повторной доставки);
 *  - interrupt() очищает всю очередь и возвращает, сколько чанков снято;
 *  - cancelUtterance(id) снимает чанки конкретной реплики.
 */
export class PlayerPlanner {
  constructor() {
    this.queue = [];
    this.current = null; // {utteranceId, sentenceIndex, pcm}
    this.currentSentence = -1;
    this.currentUtterance = null;
    this.totals = new Map(); // utteranceId → totalSentences (из tts_begin)
    this.done = new Set(); // "utteranceId:sentenceIndex" завершённых фраз
  }

  /**
   * Учёт общего числа фраз реплики (из tts_begin).
   * Отклонение контракта 467480b (agent-16): при стриминге totalSentences может
   * приходить как -1 — итоговое число предложений LLM-стрима неизвестно до конца
   * стрима. Отрицательное значение сохраняем как «итог неизвестен» (-1), а не
   * подменяем нулём: progress() для неизвестного итога вернёт null, и UI честно
   * покажет «фраза N» без знаменателя (см. formatSpeakingProgress).
   */
  setTotal(utteranceId, totalSentences) {
    if (!utteranceId) return;
    const t = totalSentences | 0;
    this.totals.set(utteranceId, t < 0 ? -1 : t);
  }

  /**
   * Поставить чанк в очередь.
   * @param {{utteranceId:string, sentenceIndex:number, pcm:ArrayLike<number>}} chunk
   * @returns {{queued:boolean, skipped?:boolean, reason?:string, position?:number}}
   */
  enqueue(chunk) {
    if (!chunk || !chunk.utteranceId) return { queued: false, skipped: true, reason: "no-utterance-id" };
    const idx = chunk.sentenceIndex | 0;
    if (this.currentUtterance === chunk.utteranceId && idx <= this.currentSentence) {
      return { queued: false, skipped: true, reason: "stale" };
    }
    this.queue.push({ utteranceId: chunk.utteranceId, sentenceIndex: idx, pcm: chunk.pcm });
    return { queued: true, position: this.queue.length };
  }

  /**
   * Взять следующий чанк для воспроизведения. Пока текущий не завершён
   * (onEnded()), next() возвращает null — гарантируем строгую последовательность.
   * @returns {{utteranceId:string, sentenceIndex:number, pcm:ArrayLike<number>}|null}
   */
  next() {
    if (this.current) return null;
    const item = this.queue.length ? this.queue.shift() : null;
    if (item) {
      this.current = item;
      this.currentUtterance = item.utteranceId;
      this.currentSentence = item.sentenceIndex;
    }
    return item;
  }

  /**
   * Сообщить, что текущий чанк завершён. Возвращает завершённый чанк или null.
   * @returns {{utteranceId:string, sentenceIndex:number, pcm:ArrayLike<number>}|null}
   */
  onEnded() {
    if (!this.current) return null;
    const ended = this.current;
    this.done.add(ended.utteranceId + ":" + ended.sentenceIndex);
    this.current = null;
    return ended;
  }

  /**
   * Прерывание: снять всю очередь и текущий чанк.
   * @returns {{cleared:number, utteranceId:string|null}}
   */
  interrupt() {
    const cleared = this.queue.length + (this.current ? 1 : 0);
    const utteranceId = this.current
      ? this.current.utteranceId
      : this.queue.length
        ? this.queue[0].utteranceId
        : null;
    this.queue = [];
    this.current = null;
    this.currentSentence = -1;
    this.currentUtterance = null;
    return { cleared, utteranceId };
  }

  /** Снять все чанки конкретной реплики (tts_cancel). */
  cancelUtterance(utteranceId) {
    const before = this.queue.length;
    this.queue = this.queue.filter((c) => c.utteranceId !== utteranceId);
    let currentCancelled = false;
    if (this.current && this.current.utteranceId === utteranceId) {
      this.current = null;
      this.currentSentence = -1;
      this.currentUtterance = null;
      currentCancelled = true;
    }
    return { removed: before - this.queue.length, currentCancelled };
  }

  /** Сколько чанков всего в работе (очередь + текущий). */
  pendingCount() {
    return this.queue.length + (this.current ? 1 : 0);
  }

  /**
   * Прогресс воспроизведения для UI («фраза 2 из 5»).
   * @returns {{utteranceId:string, totalSentences:number, doneSentences:number, currentSentence:number}|null}
   */
  progress() {
    const utteranceId = this.currentUtterance || (this.queue.length ? this.queue[0].utteranceId : null);
    if (!utteranceId) return null;
    const total = this.totals.get(utteranceId);
    let doneCount = 0;
    for (const key of this.done) {
      if (key.startsWith(utteranceId + ":")) doneCount++;
    }
    // Если сейчас ничего не играет, но очередь непуста — сообщаем фразу головы
    // очереди (её начнут играть следующей), а не -1.
    const currentSentence = this.current
      ? this.current.sentenceIndex
      : this.queue.length
        ? this.queue[0].sentenceIndex
        : -1;
    return {
      utteranceId,
      // -1 («итог неизвестен», стриминг) нормализуем в null — так же, как если
      // бы setTotal не вызывался вовсе. Знаменатель «из N» рисуется только при
      // известном N >= 1.
      totalSentences: total != null && total >= 0 ? total : null,
      doneSentences: doneCount,
      currentSentence,
    };
  }

  /** Сбросить всё (конец разговора / смена голоса). */
  reset() {
    this.queue = [];
    this.current = null;
    this.currentSentence = -1;
    this.currentUtterance = null;
    this.totals.clear();
    this.done.clear();
  }
}

/**
 * Текст прогресса фраз для статус-линии («Говорит… · фраза 2 из 5»).
 *
 * Честно обрабатывает неизвестный итог: totalSentences === null (плеер вернул
 * null для -1/отсутствия — отклонение контракта 467480b, стриминг) → «фраза N»
 * БЕЗ общего знаменателя. Не «фраза 2 из -1», не пустота. Когда итог станет
 * известен (будущий контракт) — полный прогресс «фраза N из M».
 *
 * @param {{totalSentences:number|null, currentSentence:number, doneSentences:number}|null} prog
 * @returns {string|null} null — если прогресса нет вовсе (плеер пуст)
 */
export function formatSpeakingProgress(prog) {
  if (!prog) return null;
  const cur = prog.currentSentence >= 0 ? prog.currentSentence : prog.doneSentences;
  if (prog.totalSentences != null && prog.totalSentences > 0) {
    return "фраза " + Math.min(cur + 1, prog.totalSentences) + " из " + prog.totalSentences;
  }
  return "фраза " + (cur + 1);
}

// ---------------------------------------------------------------------------
// 5. Стейт-машина разговора
// ---------------------------------------------------------------------------

export const VOICE_STATES = ["idle", "connecting", "auth", "listening", "thinking", "speaking", "interrupted", "error"];

/**
 * Разрешённые переходы (событие → новое состояние). Всё остальное — ошибка
 * программиста, reduce() вернёт {ok:false}, чтобы баг не «проглатывался» тихо.
 */
export const VOICE_TRANSITIONS = {
  idle: { start: "connecting" },
  connecting: { ws_open: "auth", fail: "error", stop: "idle" },
  auth: { ready: "listening", fail: "error", stop: "idle" },
  listening: {
    stt_partial: "listening",
    stt_final: "listening",
    assistant_delta: "thinking",
    tts_begin: "speaking",
    // tts_chunk из listening — для стриминга с неизвестным итогом (467480b):
    // фолбэк «очередь опустела» мог вернуть статус в listening, а сервер дослал
    // следующий чанк — статус честно возвращается в speaking.
    tts_chunk: "speaking",
    user_interrupt: "interrupted",
    fail: "error",
    stop: "idle",
  },
  thinking: {
    assistant_delta: "thinking",
    stt_final: "listening",
    tts_begin: "speaking",
    user_interrupt: "interrupted",
    fail: "error",
    stop: "idle",
  },
  speaking: {
    tts_chunk: "speaking",
    tts_end: "speaking",
    tts_all_end: "listening",
    user_interrupt: "interrupted",
    fail: "error",
    stop: "idle",
  },
  interrupted: {
    tts_cleared: "listening",
    fail: "error",
    stop: "idle",
  },
  error: { retry: "connecting", stop: "idle" },
};

/**
 * Чистый переход. @param {string} state @param {string} event
 * @returns {{ok:true, state:string}|{ok:false, error:string}}
 */
export function voiceTransition(state, event) {
  const table = VOICE_TRANSITIONS[state];
  if (!table) return { ok: false, error: "неизвестное состояние: " + state };
  const next = table[event];
  if (!next) return { ok: false, error: `переход "${event}" не разрешён из "${state}"` };
  return { ok: true, state: next };
}

/**
 * Обёртка со счётчиком состояния и историей (для отладки/тестов).
 */
export class ConversationStateMachine {
  constructor() {
    this.state = "idle";
    this.history = [];
  }

  send(event) {
    const r = voiceTransition(this.state, event);
    if (!r.ok) return r;
    this.history.push([this.state, event, r.state]);
    this.state = r.state;
    return r;
  }

  reset() {
    this.state = "idle";
    this.history = [];
  }
}

// ---------------------------------------------------------------------------
// 6. Backoff переподключения
// ---------------------------------------------------------------------------

/**
 * Экспоненциальная задержка переподключения: base * factor^attempt, не выше max.
 * Детерминированная (без джиттера) — тестируемая; джиттер добавляет обёртка,
 * если захочет (сейчас не нужен: один клиент на пользователя).
 * @param {number} attempt 0-база
 * @param {object} [opts] {base=500, factor=2, max=15000}
 * @returns {number} миллисекунды
 */
export function backoffDelay(attempt, opts = {}) {
  const base = opts.base != null ? opts.base : 500;
  const factor = opts.factor != null ? opts.factor : 2;
  const max = opts.max != null ? opts.max : 15000;
  const a = Math.max(0, attempt | 0);
  return Math.min(max, Math.round(base * Math.pow(factor, a)));
}

// ---------------------------------------------------------------------------
// 7. Мелкие утилиты для обёртки
// ---------------------------------------------------------------------------

/**
 * Собрать чанки ~0.5 с из потока ресемпл-отсчётов: возвращает список полных
 * чанков по chunkSamples и остаток. Чистая функция — тестируется отдельно.
 * @param {Int16Array} samples
 * @param {number} chunkSamples
 * @param {Int16Array} carry остаток от предыдущего вызова (или null)
 * @returns {{chunks:Array<Int16Array>, carry:Int16Array}}
 */
export function splitChunks(samples, chunkSamples, carry) {
  if (chunkSamples <= 0) throw new Error("splitChunks: chunkSamples должен быть > 0");
  let buf;
  if (carry && carry.length) {
    buf = new Int16Array(carry.length + samples.length);
    buf.set(carry, 0);
    buf.set(samples, carry.length);
  } else {
    buf = samples;
  }
  const chunks = [];
  let off = 0;
  while (off + chunkSamples <= buf.length) {
    chunks.push(buf.slice(off, off + chunkSamples));
    off += chunkSamples;
  }
  const rest = buf.length - off;
  const restArr = new Int16Array(rest);
  restArr.set(buf.subarray(off, off + rest), 0);
  return { chunks, carry: restArr };
}

/**
 * Сформировать текст ошибки для пользователя по коду сервера. Честно и без паники.
 * @param {string} code
 * @param {string} [message]
 * @returns {string}
 */
export function serverErrorText(code, message) {
  const known = {
    auth: "Сервер не принял токен. Проверьте токен сервис-аккаунта в настройках голосового режима.",
    consent_required: "Сервер требует согласия на обработку аудио. Подтвердите согласие и повторите.",
    rate_limited: "Слишком много запросов. Подождите немного и повторите.",
    server: "Внутренняя ошибка сервера голоса. Попробуйте позже.",
    mic: "Микрофон недоступен: разрешение не дано или устройство отсутствует. Разговор невозможен, но приложение работает.",
  };
  const base = known[code] || ("Ошибка голосового сервера: " + (code || "неизвестный код"));
  return message ? base + " (" + message + ")" : base;
}