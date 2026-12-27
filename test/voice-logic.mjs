// test/voice-logic.mjs — юнит-тесты чистой логики голосового режима P4.
//
// Запуск (без браузера, без зависимостей):
//   node test/voice-logic.mjs
// Проверено на node v22.24.0 (сервер veiro) и node v24.22.3 (bundled node на ПК).
//
// Покрывает: ресемпл PCM16, base64-кодеки, VAD-машину (тишина/речь/пауза/короткая
// реплика/гистерезис/частичные кадры), плеер-планировщик (последовательность,
// interrupt-очистка, пропуск устаревших чанков, отмена реплики, прогресс фраз),
// ветку неизвестного итога totalSentences=-1/отсутствует (контракт 467480b,
// стриминг) + текст прогресса «фраза N» без знаменателя, стейт-машину разговора,
// backoff, нарезку чанков, тексты ошибок сервера.

import {
  resamplePcm16,
  bytesToBase64,
  base64ToBytes,
  pcm16ToBase64,
  base64ToPcm16,
  VadMachine,
  PlayerPlanner,
  voiceTransition,
  ConversationStateMachine,
  backoffDelay,
  splitChunks,
  serverErrorText,
  formatSpeakingProgress,
} from "../ui/voice-logic.mjs";

// --- минимальный тест-харнесс (без node:test, чтобы работать на любом node >= 18) ---
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("ok   - " + name);
  } catch (e) {
    failed++;
    failures.push(name + ": " + (e && e.message ? e.message : String(e)));
    console.log("FAIL - " + name + ": " + (e && e.message ? e.message : String(e)));
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}

function assertEq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error((msg ? msg + ": " : "") + "ожидалось " + JSON.stringify(expected) + ", получено " + JSON.stringify(actual));
  }
}

function assertClose(actual, expected, tol, msg) {
  if (Math.abs(actual - expected) > tol) {
    throw new Error((msg ? msg + ": " : "") + "ожидалось ≈" + expected + "±" + tol + ", получено " + actual);
  }
}

function assertThrows(fn, msg) {
  let threw = false;
  try {
    fn();
  } catch (_) {
    threw = true;
  }
  if (!threw) throw new Error(msg || "ожидалось исключение");
}

// Детерминированный PRNG (xorshift32) — тесты воспроизводимы.
function makeRng(seed) {
  let s = seed >>> 0 || 1;
  return function () {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

// ===========================================================================
// 1. Ресемпл PCM16
// ===========================================================================

test("resample: 480 отсчётов 48k → 160 при 16k (длина)", () => {
  const input = new Int16Array(480);
  const out = resamplePcm16(input, 48000, 16000);
  assertEq(out.length, 160, "длина выхода");
});

test("resample: одинаковые частоты — копия без изменений", () => {
  const input = Int16Array.from([0, 100, -100, 32767, -32768]);
  const out = resamplePcm16(input, 48000, 48000);
  assertEq(out.length, input.length);
  for (let i = 0; i < input.length; i++) assertEq(out[i], input[i], "значение " + i);
  assert(out !== input, "должна возвращаться копия, а не тот же массив");
});

test("resample: пустой вход — пустой выход", () => {
  const out = resamplePcm16(new Int16Array(0), 48000, 16000);
  assertEq(out.length, 0);
});

test("resample: точное попадание в отсчёты (32k→16k, шаг 2)", () => {
  const input = Int16Array.from([0, 1000, 2000, 3000]);
  const out = resamplePcm16(input, 32000, 16000);
  assertEq(out.length, 2);
  assertEq(out[0], 0);
  assertEq(out[1], 2000);
});

test("resample: линейная интерполяция (3→2, frac=0.5)", () => {
  const input = Int16Array.from([0, 900, 1800]);
  const out = resamplePcm16(input, 3, 2);
  assertEq(out.length, 2);
  assertEq(out[0], 0);
  assertEq(out[1], 1350, "900 + (1800-900)*0.5");
});

test("resample: дробная позиция (44.1k→16k)", () => {
  // ratio = 44.1/16 = 2.75625; выходной отсчёт i=1 → pos=2.75625 → между input[2]=0 и input[3]=1000
  const input = Int16Array.from([0, 0, 0, 1000, 0, 0, 0, 0, 0, 0, 0]);
  const out = resamplePcm16(input, 44100, 16000);
  assertEq(out.length, 4, "round(11*16/44.1)=4");
  assertEq(out[0], 0);
  assertClose(out[1], 756, 1, "0 + 1000*0.75625 ≈ 756");
});

test("resample: крайние точки сохраняются точно", () => {
  const input = Int16Array.from([12345, 0, 0, 0, 0, -54321]);
  const out = resamplePcm16(input, 48000, 16000);
  assertEq(out[0], 12345, "первый отсчёт");
  // последний выходной отсчёт: pos = (outLen-1)*3; outLen=2 → pos=3 → input[3]=0
  assertEq(out[out.length - 1], 0);
});

test("resample: синус 48k→16k, длина и диапазон", () => {
  const n = 4800;
  const input = new Int16Array(n);
  for (let i = 0; i < n; i++) input[i] = Math.round(10000 * Math.sin((2 * Math.PI * 440 * i) / 48000));
  const out = resamplePcm16(input, 48000, 16000);
  assertEq(out.length, 1600);
  for (let i = 0; i < out.length; i++) {
    assert(out[i] >= -32768 && out[i] <= 32767, "диапазон PCM16 на " + i);
  }
});

test("resample: недопустимые частоты — ошибка", () => {
  assertThrows(() => resamplePcm16(new Int16Array(4), 0, 16000), "fromRate=0");
  assertThrows(() => resamplePcm16(new Int16Array(4), 48000, -1), "toRate=-1");
  assertThrows(() => resamplePcm16(new Int16Array(4), NaN, 16000), "fromRate=NaN");
});

// ===========================================================================
// 2. Base64 / PCM16 кодеки
// ===========================================================================

test("base64: известные векторы", () => {
  assertEq(bytesToBase64(new Uint8Array([])), "", "пусто");
  assertEq(bytesToBase64(new Uint8Array([77, 97, 110])), "TWFu", "Man");
  assertEq(bytesToBase64(new Uint8Array([0])), "AA==", "один ноль");
  assertEq(bytesToBase64(new Uint8Array([255])), "/w==", "один 0xFF");
  assertEq(bytesToBase64(new Uint8Array([255, 255])), "//8=", "два 0xFF");
});

test("base64: round-trip случайных байтов (0..120)", () => {
  const rng = makeRng(42);
  for (let len = 0; len <= 120; len++) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = Math.floor(rng() * 256);
    const enc = bytesToBase64(bytes);
    const dec = base64ToBytes(enc);
    assertEq(dec.length, len, "длина при len=" + len);
    for (let i = 0; i < len; i++) assertEq(dec[i], bytes[i], "байт " + i + " при len=" + len);
  }
});

test("base64: битая строка — честная ошибка", () => {
  assertThrows(() => base64ToBytes("AB!CD"), "восклицательный знак");
  assertThrows(() => base64ToBytes(123), "не строка");
});

test("pcm16: round-trip с краями диапазона", () => {
  const pcm = Int16Array.from([0, 1, -1, 32767, -32768, 12345, -12345]);
  const enc = pcm16ToBase64(pcm);
  const dec = base64ToPcm16(enc);
  assertEq(dec.length, pcm.length);
  for (let i = 0; i < pcm.length; i++) assertEq(dec[i], pcm[i], "отсчёт " + i);
});

test("pcm16: base64ToPcm16 — нечётное число байтов — ошибка", () => {
  // "AA==" декодируется в 1 байт → нечётно
  assertThrows(() => base64ToPcm16("AA=="), "нечётная длина");
});

// ===========================================================================
// 3. VAD-машина
// ===========================================================================

const SR = 16000;
const FRAME = 512; // 32 мс

function toneFrames(seconds, amplitude, frameCount) {
  // амплитуда постоянная (RMS = amplitude/sqrt(2) для синуса, но нам важнее пороги:
  // используем меандр ±amplitude → RMS = amplitude)
  const out = [];
  const total = Math.round(seconds * SR);
  let pos = 0;
  while (pos < total) {
    const f = new Int16Array(Math.min(FRAME, total - pos));
    for (let i = 0; i < f.length; i++) f[i] = (Math.floor((pos + i) / 16) % 2 === 0 ? amplitude : -amplitude);
    out.push(f);
    pos += f.length;
  }
  return out;
}

function silenceFrames(seconds) {
  return toneFrames(seconds, 0, 0);
}

test("VAD: тишина не даёт событий", () => {
  const vad = new VadMachine({ sampleRate: SR, frameSize: FRAME });
  const frames = silenceFrames(3);
  let events = [];
  for (const f of frames) events = events.concat(vad.feed(f));
  assertEq(events.length, 0, "событий в тишине нет");
  assertEq(vad.state, "silence");
});

test("VAD: речь → speech_start, пауза 0.6с → utterance_end (kept)", () => {
  const vad = new VadMachine({ sampleRate: SR, frameSize: FRAME, pauseMs: 600, minUtteranceMs: 300 });
  let events = [];
  for (const f of toneFrames(0.5, 8000)) events = events.concat(vad.feed(f));
  assertEq(events.length, 1, "только speech_start");
  assertEq(events[0].type, "speech_start");
  assertEq(vad.state, "speech");
  // тишина 0.7 с > 0.6 с паузы
  for (const f of silenceFrames(0.7)) events = events.concat(vad.feed(f));
  assertEq(events.length, 2);
  assertEq(events[1].type, "utterance_end");
  assertEq(events[1].kept, true, "реплика 0.5с ≥ 0.3с — сохраняем");
  assertClose(events[1].durationMs, 500, 40, "длительность ≈0.5с");
  assertEq(vad.state, "silence");
});

test("VAD: короткая реплика (0.2с) — kept=false (отбрасывается)", () => {
  const vad = new VadMachine({ sampleRate: SR, frameSize: FRAME, pauseMs: 600, minUtteranceMs: 300 });
  let events = [];
  for (const f of toneFrames(0.2, 8000)) events = events.concat(vad.feed(f));
  for (const f of silenceFrames(0.7)) events = events.concat(vad.feed(f));
  const ends = events.filter((e) => e.type === "utterance_end");
  assertEq(ends.length, 1);
  assertEq(ends[0].kept, false, "0.2с < 0.3с — отбрасываем");
  assertClose(ends[0].durationMs, 200, 40);
});

test("VAD: речь возобновилась в окне паузы — одно продолжение, без разрыва", () => {
  const vad = new VadMachine({ sampleRate: SR, frameSize: FRAME, pauseMs: 600, minUtteranceMs: 300 });
  let events = [];
  // Длительности кратны кадру 512 отсчётов (32 мс), чтобы кадры не смешивали
  // речь и тишину на границах — иначе RMS граничного кадра зависит от фазы.
  for (const f of toneFrames(0.32, 8000)) events = events.concat(vad.feed(f)); // 10 кадров речи
  for (const f of silenceFrames(0.32)) events = events.concat(vad.feed(f)); // < 0.6с — не рвём
  for (const f of toneFrames(0.32, 8000)) events = events.concat(vad.feed(f)); // ещё 10 кадров
  const starts = events.filter((e) => e.type === "speech_start");
  assertEq(starts.length, 1, "один speech_start на всю реплику");
  for (const f of silenceFrames(0.704)) events = events.concat(vad.feed(f));
  const ends = events.filter((e) => e.type === "utterance_end");
  assertEq(ends.length, 1, "один utterance_end");
  // Длительность — по кадрам реальной речи: 10+10 кадров = 10240 отсчётов = 640 мс
  // (пауза 0.32с не входит).
  assertClose(ends[0].durationMs, 640, 40, "0.32+0.32 речи = 640 мс, пауза исключена");
  assertEq(ends[0].kept, true);
});

test("VAD: гистерезис — RMS между порогами не обрывает реплику", () => {
  // пороги 0.02/0.01; меандр амплитудой 500 → RMS ≈ 0.0152 — между порогами
  const vad = new VadMachine({ sampleRate: SR, frameSize: FRAME, speechThreshold: 0.02, silenceThreshold: 0.01, pauseMs: 600, minUtteranceMs: 300 });
  let events = [];
  for (const f of toneFrames(0.3, 8000)) events = events.concat(vad.feed(f));
  assertEq(vad.state, "speech");
  for (const f of toneFrames(0.5, 500)) events = events.concat(vad.feed(f)); // «тише», но выше silenceThreshold
  const endsMid = events.filter((e) => e.type === "utterance_end");
  assertEq(endsMid.length, 0, "реплика не должна обрываться на RMS между порогами");
  assertEq(vad.state, "speech");
  for (const f of silenceFrames(0.7)) events = events.concat(vad.feed(f));
  const ends = events.filter((e) => e.type === "utterance_end");
  assertEq(ends.length, 1);
});

test("VAD: частичные кадры копятся и обрабатываются по мере накопления", () => {
  const vad = new VadMachine({ sampleRate: SR, frameSize: FRAME });
  const speech = new Int16Array(100);
  for (let i = 0; i < 100; i++) speech[i] = 8000;
  let events = vad.feed(speech);
  assertEq(events.length, 0, "100 < 512 — кадр ещё не собран");
  // досылаем до полного кадра речи
  const rest = new Int16Array(FRAME - 100);
  for (let i = 0; i < rest.length; i++) rest[i] = 8000;
  events = vad.feed(rest);
  assertEq(events.length, 1, "кадр собрался → speech_start");
});

test("VAD: reset() сбрасывает состояние", () => {
  const vad = new VadMachine({ sampleRate: SR, frameSize: FRAME });
  for (const f of toneFrames(0.5, 8000)) vad.feed(f);
  assertEq(vad.state, "speech");
  vad.reset();
  assertEq(vad.state, "silence");
  assertEq(vad.utteranceSamples, 0);
});

test("VAD: silenceThreshold > speechThreshold — ошибка конфигурации", () => {
  assertThrows(() => new VadMachine({ speechThreshold: 0.01, silenceThreshold: 0.02 }), "перепутанные пороги");
});

// ===========================================================================
// 4. Плеер-планировщик
// ===========================================================================

test("planner: строгая последовательность чанков", () => {
  const p = new PlayerPlanner();
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  p.enqueue({ utteranceId: "u1", sentenceIndex: 1, pcm: new Int16Array([2]) });
  p.enqueue({ utteranceId: "u1", sentenceIndex: 2, pcm: new Int16Array([3]) });
  assertEq(p.pendingCount(), 3);
  const a = p.next();
  assertEq(a.sentenceIndex, 0);
  assertEq(p.next(), null, "пока текущий не завершён — null");
  p.onEnded();
  const b = p.next();
  assertEq(b.sentenceIndex, 1);
  p.onEnded();
  const c = p.next();
  assertEq(c.sentenceIndex, 2);
  p.onEnded();
  assertEq(p.next(), null, "очередь пуста");
  assertEq(p.pendingCount(), 0);
});

test("planner: устаревший чанк (sentenceIndex <= текущего) пропускается", () => {
  const p = new PlayerPlanner();
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  p.next(); // играем фразу 0
  const dup = p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([9]) });
  assertEq(dup.queued, false);
  assertEq(dup.skipped, true);
  assertEq(dup.reason, "stale");
  const older = p.enqueue({ utteranceId: "u1", sentenceIndex: -1, pcm: new Int16Array([9]) });
  assertEq(older.queued, false, "ещё более старый — тоже пропуск");
});

test("planner: interrupt очищает очередь и текущий чанк", () => {
  const p = new PlayerPlanner();
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  p.enqueue({ utteranceId: "u1", sentenceIndex: 1, pcm: new Int16Array([2]) });
  p.enqueue({ utteranceId: "u1", sentenceIndex: 2, pcm: new Int16Array([3]) });
  p.next(); // текущий = фраза 0, в очереди 2
  const r = p.interrupt();
  assertEq(r.cleared, 3, "2 в очереди + 1 текущий");
  assertEq(r.utteranceId, "u1");
  assertEq(p.pendingCount(), 0);
  assertEq(p.next(), null);
});

test("planner: cancelUtterance снимает только чанки своей реплики", () => {
  const p = new PlayerPlanner();
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  p.enqueue({ utteranceId: "u2", sentenceIndex: 0, pcm: new Int16Array([2]) });
  p.enqueue({ utteranceId: "u1", sentenceIndex: 1, pcm: new Int16Array([3]) });
  const r = p.cancelUtterance("u1");
  assertEq(r.removed, 2);
  assertEq(p.pendingCount(), 1);
  const nxt = p.next();
  assertEq(nxt.utteranceId, "u2", "остался только чанк u2");
});

test("planner: cancelUtterance снимает и текущий чанк реплики", () => {
  const p = new PlayerPlanner();
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  p.next();
  const r = p.cancelUtterance("u1");
  assertEq(r.currentCancelled, true);
  assertEq(p.pendingCount(), 0);
});

test("planner: прогресс фраз (setTotal + doneSentences)", () => {
  const p = new PlayerPlanner();
  p.setTotal("u1", 3);
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  p.enqueue({ utteranceId: "u1", sentenceIndex: 1, pcm: new Int16Array([2]) });
  p.enqueue({ utteranceId: "u1", sentenceIndex: 2, pcm: new Int16Array([3]) });
  let prog = p.progress();
  assertEq(prog.totalSentences, 3);
  assertEq(prog.doneSentences, 0);
  p.next();
  p.onEnded();
  p.next();
  p.onEnded();
  prog = p.progress();
  assertEq(prog.doneSentences, 2);
  assertEq(prog.totalSentences, 3);
  assertEq(prog.currentSentence, 2, "текущая фраза 2 (третья)");
});

// --- ветка 467480b: totalSentences = -1 / отсутствует при стриминге ---

test("planner: setTotal(-1) — итог неизвестен, progress.totalSentences = null", () => {
  const p = new PlayerPlanner();
  p.setTotal("u1", -1);
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  p.enqueue({ utteranceId: "u1", sentenceIndex: 1, pcm: new Int16Array([2]) });
  const prog = p.progress();
  assertEq(prog.totalSentences, null, "-1 нормализуется в null (итог неизвестен), а не в 0 и не в -1");
  assertEq(prog.doneSentences, 0);
  assertEq(prog.currentSentence, 0);
  p.next();
  p.onEnded();
  const prog2 = p.progress();
  assertEq(prog2.totalSentences, null, "после завершения фразы итог всё ещё неизвестен");
  assertEq(prog2.doneSentences, 1);
});

test("planner: setTotal не вызывался — totalSentences = null", () => {
  const p = new PlayerPlanner();
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  const prog = p.progress();
  assertEq(prog.totalSentences, null, "без setTotal итог неизвестен");
  assertEq(prog.currentSentence, 0);
});

test("planner: после -1 пришёл известный итог — перезапись", () => {
  const p = new PlayerPlanner();
  p.setTotal("u1", -1);
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  assertEq(p.progress().totalSentences, null, "сначала итог неизвестен");
  p.setTotal("u1", 4); // будущий контракт: сервер дослал известный итог
  const prog = p.progress();
  assertEq(prog.totalSentences, 4, "известный итог перезаписывает неизвестный");
});

test("planner: setTotal(0) — валидный ноль сохраняется (не смешивать с неизвестным)", () => {
  const p = new PlayerPlanner();
  p.setTotal("u1", 0);
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  const prog = p.progress();
  assertEq(prog.totalSentences, 0, "ноль — валидное значение, не null");
});

test("formatSpeakingProgress: известный итог — «фраза N из M»", () => {
  assertEq(formatSpeakingProgress({ totalSentences: 5, currentSentence: 1, doneSentences: 1 }), "фраза 2 из 5");
  assertEq(formatSpeakingProgress({ totalSentences: 5, currentSentence: 0, doneSentences: 0 }), "фраза 1 из 5");
  assertEq(formatSpeakingProgress({ totalSentences: 3, currentSentence: 2, doneSentences: 2 }), "фраза 3 из 3");
});

test("formatSpeakingProgress: итог неизвестен (null) — «фраза N» БЕЗ знаменателя", () => {
  // Ветка 467480b: не «фраза 2 из -1», не «фраза 2 из null», не пустота.
  assertEq(formatSpeakingProgress({ totalSentences: null, currentSentence: 1, doneSentences: 1 }), "фраза 2");
  assertEq(formatSpeakingProgress({ totalSentences: null, currentSentence: -1, doneSentences: 0 }), "фраза 1");
  assertEq(formatSpeakingProgress({ totalSentences: null, currentSentence: -1, doneSentences: 3 }), "фраза 4");
});

test("formatSpeakingProgress: крайние случаи — null-прогресс, ноль, за скопом", () => {
  assertEq(formatSpeakingProgress(null), null, "плеер пуст — текста нет");
  assertEq(formatSpeakingProgress({ totalSentences: 0, currentSentence: -1, doneSentences: 0 }), "фраза 1", "ноль — без знаменателя");
  assertEq(formatSpeakingProgress({ totalSentences: 2, currentSentence: 5, doneSentences: 2 }), "фраза 2 из 2", "за скопом — клампим");
});

test("planner: progress() без реплик — null; reset() очищает всё", () => {
  const p = new PlayerPlanner();
  assertEq(p.progress(), null);
  p.setTotal("u1", 2);
  p.enqueue({ utteranceId: "u1", sentenceIndex: 0, pcm: new Int16Array([1]) });
  p.reset();
  assertEq(p.pendingCount(), 0);
  assertEq(p.progress(), null);
  assertEq(p.totals.size, 0);
});

test("planner: чанк без utteranceId не ставится", () => {
  const p = new PlayerPlanner();
  const r = p.enqueue({ sentenceIndex: 0, pcm: new Int16Array([1]) });
  assertEq(r.queued, false);
  assertEq(p.pendingCount(), 0);
});

// ===========================================================================
// 5. Стейт-машина разговора
// ===========================================================================

test("state: счастливый путь разговора", () => {
  let s = "idle";
  const path = [
    ["start", "connecting"],
    ["ws_open", "auth"],
    ["ready", "listening"],
    ["stt_partial", "listening"],
    ["stt_final", "listening"],
    ["assistant_delta", "thinking"],
    ["assistant_delta", "thinking"],
    ["tts_begin", "speaking"],
    ["tts_chunk", "speaking"],
    ["tts_end", "speaking"],
    ["tts_all_end", "listening"],
    ["user_interrupt", "interrupted"],
    ["tts_cleared", "listening"],
    ["stop", "idle"],
  ];
  for (const [event, expected] of path) {
    const r = voiceTransition(s, event);
    assert(r.ok, "переход " + event + " из " + s + " должен быть разрешён");
    assertEq(r.state, expected, "после " + event);
    s = r.state;
  }
});

test("state: недопустимые переходы отклоняются честно", () => {
  const r1 = voiceTransition("idle", "ready");
  assertEq(r1.ok, false);
  assert(r1.error.includes("ready"), "в ошибке имя события");
  const r2 = voiceTransition("listening", "ready");
  assertEq(r2.ok, false);
  const r3 = voiceTransition("error", "ready");
  assertEq(r3.ok, false, "из error только retry/stop");
  const r4 = voiceTransition("nonexistent", "start");
  assertEq(r4.ok, false);
});

test("state: error → retry → connecting → fail → error (цикл переподключения)", () => {
  let s = "listening";
  s = voiceTransition(s, "fail").state;
  assertEq(s, "error");
  s = voiceTransition(s, "retry").state;
  assertEq(s, "connecting");
  s = voiceTransition(s, "fail").state;
  assertEq(s, "error");
  s = voiceTransition(s, "stop").state;
  assertEq(s, "idle");
});

test("state: tts_chunk из listening разрешён (стриминг с неизвестным итогом, 467480b)", () => {
  // Фолбэк «очередь опустела» вернул статус в listening, а сервер дослал чанк —
  // статус честно возвращается в speaking.
  const r = voiceTransition("listening", "tts_chunk");
  assert(r.ok, "tts_chunk из listening должен быть разрешён");
  assertEq(r.state, "speaking");
});

test("state: ConversationStateMachine ведёт историю", () => {
  const sm = new ConversationStateMachine();
  assertEq(sm.state, "idle");
  sm.send("start");
  sm.send("ws_open");
  sm.send("ready");
  assertEq(sm.state, "listening");
  assertEq(sm.history.length, 3);
  assertEq(sm.history[0][0], "idle");
  assertEq(sm.history[2][2], "listening");
  const bad = sm.send("tts_begin");
  assertEq(bad.ok, true); // listening → speaking разрешён
  sm.reset();
  assertEq(sm.state, "idle");
  assertEq(sm.history.length, 0);
});

// ===========================================================================
// 6. Backoff
// ===========================================================================

test("backoff: экспоненциальная последовательность с потолком", () => {
  assertEq(backoffDelay(0), 500);
  assertEq(backoffDelay(1), 1000);
  assertEq(backoffDelay(2), 2000);
  assertEq(backoffDelay(3), 4000);
  assertEq(backoffDelay(4), 8000);
  assertEq(backoffDelay(5), 15000, "потолок 15с");
  assertEq(backoffDelay(100), 15000, "дальше потолка — тот же потолок");
  assertEq(backoffDelay(-3), 500, "отрицательный attempt → база");
});

test("backoff: кастомные параметры", () => {
  assertEq(backoffDelay(0, { base: 1000, factor: 1.5, max: 5000 }), 1000);
  assertEq(backoffDelay(2, { base: 1000, factor: 1.5, max: 5000 }), 2250);
  assertEq(backoffDelay(10, { base: 1000, factor: 1.5, max: 5000 }), 5000);
});

// ===========================================================================
// 7. Нарезка чанков ~0.5 с
// ===========================================================================

test("splitChunks: нарезка и остаток", () => {
  const samples = new Int16Array(1000);
  for (let i = 0; i < 1000; i++) samples[i] = i;
  const r1 = splitChunks(samples, 400, null);
  assertEq(r1.chunks.length, 2);
  assertEq(r1.chunks[0].length, 400);
  assertEq(r1.chunks[1].length, 400);
  assertEq(r1.carry.length, 200);
  assertEq(r1.carry[0], 800, "остаток продолжает поток");
  const r2 = splitChunks(new Int16Array([1, 2, 3]), 400, r1.carry);
  assertEq(r2.chunks.length, 0, "200+3=203 < 400 — полный чанк не собрался");
  assertEq(r2.carry.length, 203, "весь остаток копится дальше");
});

test("splitChunks: точное деление без остатка", () => {
  const r = splitChunks(new Int16Array(800), 400, null);
  assertEq(r.chunks.length, 2);
  assertEq(r.carry.length, 0);
});

test("splitChunks: chunkSamples <= 0 — ошибка", () => {
  assertThrows(() => splitChunks(new Int16Array(10), 0, null));
  assertThrows(() => splitChunks(new Int16Array(10), -5, null));
});

// ===========================================================================
// 8. Тексты ошибок сервера
// ===========================================================================

test("serverErrorText: известные коды — понятный русский текст", () => {
  const auth = serverErrorText("auth");
  assert(auth.includes("токен"), "auth упоминает токен");
  const consent = serverErrorText("consent_required");
  assert(consent.includes("согласие") || consent.includes("Согласие"), "consent_required упоминает согласие");
  const mic = serverErrorText("mic");
  assert(mic.includes("микрофон") || mic.includes("Микрофон"), "mic упоминает микрофон");
});

test("serverErrorText: неизвестный код — честно, с кодом и message", () => {
  const t = serverErrorText("weird_code", "подробности");
  assert(t.includes("weird_code"), "код в тексте");
  assert(t.includes("подробности"), "message в тексте");
});

// ===========================================================================
// Итог
// ===========================================================================

console.log("");
console.log("Итого: " + passed + " ok, " + failed + " FAIL");
if (failed > 0) {
  console.log("Провалы:");
  for (const f of failures) console.log("  - " + f);
  process.exit(1);
}
process.exit(0);