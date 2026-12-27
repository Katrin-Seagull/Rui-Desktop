// test/side-update-logic.mjs — юнит-тесты чистой логики сайд-кнопки обновлений P4.
//
// Запуск (без браузера, без зависимостей):
//   node test/side-update-logic.mjs
// Проверено на node v22.24.0 (сервер veiro) и node v24.22.3 (bundled node на ПК).
//
// Покрывает: решение о показе кнопки (configured/pubkey/available/сравнение версий/
// ошибка фида), состояние кнопки по фазам прогресса, интервалы и дебаунс
// периодической проверки (чистые предикаты под мок-таймеры), решение о «гасении»
// кнопки, тексты и действия поповера, aria-подписи, константы-интервалы.

import {
  decideSideButtonState,
  isSideButtonVisibleState,
  shouldFadeOut,
  progressButtonState,
  shouldRunPeriodicCheck,
  shouldCheckOnFocus,
  popoverModel,
  sideButtonAria,
  CHECK_INTERVAL_MS,
  FADE_MS,
  VISIBILITY_DEBOUNCE_MS,
} from "../ui/side-update-logic.mjs";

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

// Вспомогательные фикстуры
const okStatus = { configured: true, currentVersion: "0.5.0", channel: "stable", endpoint: "https://example/latest.json", pubkeyPresent: true };
const notConfiguredStatus = { configured: false, reason: "подпись не настроена", currentVersion: "0.5.0", pubkeyPresent: false };
const availCheck = { ok: true, available: true, currentVersion: "0.5.0", version: "0.6.0", notes: "- фиксы", pubDate: "2026-12-27T15:13:00Z", message: "Доступно обновление v0.6.0", pubkeyConfigured: true };
const uptodateCheck = { ok: true, available: false, currentVersion: "0.5.0", message: "Установлена последняя версия v0.5.0", pubkeyConfigured: true };
const feedErrCheck = { ok: false, available: false, currentVersion: "0.5.0", error: "release not found", pubkeyConfigured: true };

// ===========================================================================
// 1. decideSideButtonState — решение о показе (ядро задачи)
// ===========================================================================

test("decide: апдейтер не настроен (status=null) → hidden/not-configured", () => {
  const r = decideSideButtonState({ status: null, check: availCheck });
  assertEq(r.state, "hidden");
  assertEq(r.reason, "not-configured");
});

test("decide: configured=false → hidden (мусора не показываем)", () => {
  const r = decideSideButtonState({ status: notConfiguredStatus, check: availCheck });
  assertEq(r.state, "hidden");
  assertEq(r.reason, "not-configured");
});

test("decide: pubkeyPresent=false → hidden даже при available", () => {
  const r = decideSideButtonState({ status: { ...okStatus, pubkeyPresent: false }, check: availCheck });
  assertEq(r.state, "hidden");
  assertEq(r.reason, "not-configured");
});

test("decide: есть обновление (available, pubkey, версия≠текущей) → available + version", () => {
  const r = decideSideButtonState({ status: okStatus, check: availCheck, phase: "idle" });
  assertEq(r.state, "available");
  assertEq(r.reason, "available");
  assertEq(r.version, "0.6.0");
});

test("decide: available но версия === текущей → hidden (не обновление)", () => {
  const r = decideSideButtonState({ status: okStatus, check: { ...availCheck, version: "0.5.0" }, phase: "idle" });
  assertEq(r.state, "hidden");
});

test("decide: available но pubkeyConfigured=false → hidden (защитный гейт)", () => {
  const r = decideSideButtonState({ status: okStatus, check: { ...availCheck, pubkeyConfigured: false }, phase: "idle" });
  assertEq(r.state, "hidden");
});

test("decide: available без version → hidden", () => {
  const r = decideSideButtonState({ status: okStatus, check: { ...availCheck, version: "" }, phase: "idle" });
  assertEq(r.state, "hidden");
});

test("decide: ошибка фида (ok=false) → neutral (без мигания)", () => {
  const r = decideSideButtonState({ status: okStatus, check: feedErrCheck, phase: "idle" });
  assertEq(r.state, "neutral");
  assertEq(r.reason, "feed-error");
});

test("decide: актуально (ok, !available) → hidden/up-to-date", () => {
  const r = decideSideButtonState({ status: okStatus, check: uptodateCheck, phase: "idle" });
  assertEq(r.state, "hidden");
  assertEq(r.reason, "up-to-date");
});

test("decide: ещё не проверяли (check=null, настроен) → hidden/no-check-yet", () => {
  const r = decideSideButtonState({ status: okStatus, check: null, phase: "idle" });
  assertEq(r.state, "hidden");
  assertEq(r.reason, "no-check-yet");
});

test("decide: фаза downloading приоритетнее available → downloading", () => {
  const r = decideSideButtonState({ status: okStatus, check: availCheck, phase: "downloading" });
  assertEq(r.state, "downloading");
  assertEq(r.reason, "downloading");
});

test("decide: скачано (downloaded.version) → ready + version", () => {
  const r = decideSideButtonState({ status: okStatus, check: availCheck, phase: "idle", downloaded: { version: "0.6.0", sizeBytes: 123 } });
  assertEq(r.state, "ready");
  assertEq(r.reason, "ready");
  assertEq(r.version, "0.6.0");
});

test("decide: downloaded с пустым version → не ready", () => {
  const r = decideSideButtonState({ status: okStatus, check: availCheck, phase: "idle", downloaded: { version: "  ", sizeBytes: 123 } });
  assert(r.state !== "ready", "пустой version не должен давать ready");
});

test("decide: null input безопасен → hidden/not-configured", () => {
  const r = decideSideButtonState(null);
  assertEq(r.state, "hidden");
  assertEq(r.reason, "not-configured");
});

test("decide: undefined input безопасен", () => {
  const r = decideSideButtonState(undefined);
  assertEq(r.state, "hidden");
});

// ===========================================================================
// 2. isSideButtonVisibleState / shouldFadeOut
// ===========================================================================

test("visibleState: available/downloading/ready видны; hidden/neutral — нет", () => {
  assertEq(isSideButtonVisibleState("available"), true);
  assertEq(isSideButtonVisibleState("downloading"), true);
  assertEq(isSideButtonVisibleState("ready"), true);
  assertEq(isSideButtonVisibleState("hidden"), false);
  assertEq(isSideButtonVisibleState("neutral"), false);
});

test("fadeOut: из видимого в hidden → true (гасим с задержкой)", () => {
  assertEq(shouldFadeOut("available", "hidden"), true);
  assertEq(shouldFadeOut("downloading", "hidden"), true);
  assertEq(shouldFadeOut("ready", "hidden"), true);
  assertEq(shouldFadeOut("neutral", "hidden"), true);
});

test("fadeOut: hidden→hidden, visible→visible, hidden→visible → false", () => {
  assertEq(shouldFadeOut("hidden", "hidden"), false);
  assertEq(shouldFadeOut("available", "available"), false);
  assertEq(shouldFadeOut("hidden", "available"), false);
  assertEq(shouldFadeOut("available", "downloading"), false);
});

// ===========================================================================
// 3. progressButtonState — состояние кнопки по фазам прогресса
// ===========================================================================

test("progress: percent из события используется напрямую", () => {
  const r = progressButtonState({ phase: "progress", version: "0.6.0", percent: 42, receivedBytes: 100, totalBytes: 200 });
  assertEq(r.percent, 42);
  assertEq(r.indeterminate, false);
  assertEq(r.version, "0.6.0");
});

test("progress: процент считается из receivedBytes/totalBytes (floor как в Rust)", () => {
  const r = progressButtonState({ phase: "progress", receivedBytes: 250, totalBytes: 1000 });
  assertEq(r.percent, 25);
  assertEq(r.indeterminate, false);
});

test("progress: неизвестный размер (нет totalBytes) → indeterminate", () => {
  const r = progressButtonState({ phase: "progress", receivedBytes: 250, totalBytes: null });
  assertEq(r.percent, null);
  assertEq(r.indeterminate, true);
});

test("progress: totalBytes=0 → indeterminate (деление на ноль)", () => {
  const r = progressButtonState({ phase: "progress", receivedBytes: 250, totalBytes: 0 });
  assertEq(r.indeterminate, true);
});

test("progress: percent клампится в 0..100", () => {
  assertEq(progressButtonState({ phase: "progress", percent: 150 }).percent, 100);
  assertEq(progressButtonState({ phase: "progress", percent: -20 }).percent, 0);
});

test("progress: label берётся из phaseStatusText (фаза started)", () => {
  const r = progressButtonState({ phase: "started", version: "0.6.0" });
  assert(r.label.includes("Скачиваю"), "label должен содержать «Скачиваю»: " + r.label);
  assert(r.label.includes("0.6.0"), "label должен содержать версию");
});

test("progress: null event безопасен → indeterminate", () => {
  const r = progressButtonState(null);
  assertEq(r.indeterminate, true);
  assertEq(r.percent, null);
});

// ===========================================================================
// 4. Периодическая проверка: интервал + дебаунс (чистые предикаты под мок-таймеры)
// ===========================================================================

test("интервалы: CHECK_INTERVAL_MS = 30 минут", () => {
  assertEq(CHECK_INTERVAL_MS, 30 * 60 * 1000);
});

test("интервалы: FADE_MS и VISIBILITY_DEBOUNCE_MS — положительные", () => {
  assert(FADE_MS > 0, "FADE_MS должен быть > 0");
  assert(VISIBILITY_DEBOUNCE_MS > 0, "VISIBILITY_DEBOUNCE_MS должен быть > 0");
});

test("periodic: ещё не проверяли (lastCheckAt=null) → true", () => {
  assertEq(shouldRunPeriodicCheck({ lastCheckAt: null, now: 1000, busy: false }), true);
});

test("periodic: busy=true → false (дебаунс, вторая проверка не стартует)", () => {
  assertEq(shouldRunPeriodicCheck({ lastCheckAt: null, now: 1000, busy: true }), false);
  assertEq(shouldRunPeriodicCheck({ lastCheckAt: 0, now: 99999999, busy: true }), false);
});

test("periodic: прошло меньше интервала → false", () => {
  const t0 = 1_000_000;
  assertEq(shouldRunPeriodicCheck({ lastCheckAt: t0, now: t0 + CHECK_INTERVAL_MS - 1, busy: false }), false);
});

test("periodic: прошло ровно интервала → true (граница)", () => {
  const t0 = 1_000_000;
  assertEq(shouldRunPeriodicCheck({ lastCheckAt: t0, now: t0 + CHECK_INTERVAL_MS, busy: false }), true);
});

test("periodic: прошло больше интервала → true", () => {
  const t0 = 1_000_000;
  assertEq(shouldRunPeriodicCheck({ lastCheckAt: t0, now: t0 + CHECK_INTERVAL_MS + 1, busy: false }), true);
});

test("periodic: свой intervalMs используется вместо дефолта", () => {
  const t0 = 1_000_000;
  assertEq(shouldRunPeriodicCheck({ lastCheckAt: t0, now: t0 + 5000, busy: false, intervalMs: 5000 }), true);
  assertEq(shouldRunPeriodicCheck({ lastCheckAt: t0, now: t0 + 4999, busy: false, intervalMs: 5000 }), false);
});

test("periodic: некорректный now (NaN) → false (защита)", () => {
  assertEq(shouldRunPeriodicCheck({ lastCheckAt: 0, now: NaN, busy: false }), false);
});

test("focus: busy → false", () => {
  assertEq(shouldCheckOnFocus({ lastCheckAt: null, now: 1000, busy: true }), false);
});

test("focus: ещё не проверяли → true", () => {
  assertEq(shouldCheckOnFocus({ lastCheckAt: null, now: 1000, busy: false }), true);
});

test("focus: внутри дебаунса → false, после дебаунса → true", () => {
  const t0 = 1_000_000;
  assertEq(shouldCheckOnFocus({ lastCheckAt: t0, now: t0 + VISIBILITY_DEBOUNCE_MS - 1, busy: false }), false);
  assertEq(shouldCheckOnFocus({ lastCheckAt: t0, now: t0 + VISIBILITY_DEBOUNCE_MS, busy: false }), true);
});

test("focus: дебаунс меньше периодического интервала (фокус проверяет чаще)", () => {
  assert(VISIBILITY_DEBOUNCE_MS < CHECK_INTERVAL_MS, "дебаунс фокуса должен быть короче интервала");
});

// ===========================================================================
// 5. Тексты и действия поповера
// ===========================================================================

test("popover: available → заголовок с версией, действия Скачать+Установить(disabled)", () => {
  const m = popoverModel({ state: "available", check: availCheck, status: okStatus });
  assertEq(m.title, "Доступно обновление v0.6.0");
  assert(m.subtitle.includes("0.5.0"), "подзаголовок содержит текущую версию");
  assert(m.subtitle.includes("27.12.2026"), "подзаголовок содержит дату публикации");
  assertEq(m.notes, "- фиксы");
  assertEq(m.actions.length, 2);
  assertEq(m.actions[0].id, "download");
  assertEq(m.actions[0].primary, true);
  assertEq(m.actions[1].id, "install");
  assertEq(m.actions[1].disabled, true);
});

test("popover: ready → заголовок «скачано», действие Установить", () => {
  const m = popoverModel({ state: "ready", downloaded: { version: "0.6.0", sizeBytes: 5120 }, check: availCheck, status: okStatus });
  assertEq(m.title, "Обновление v0.6.0 скачано");
  assert(m.subtitle.includes("готово к установке"), "подзаголовок про готовность");
  assertEq(m.actions.length, 1);
  assertEq(m.actions[0].id, "install");
  assertEq(m.actions[0].primary, true);
});

test("popover: downloading → заголовок «Скачивание», note про игнор кликов, без действий", () => {
  const m = popoverModel({ state: "downloading", progress: { phase: "progress", version: "0.6.0", percent: 40 }, status: okStatus });
  assert(m.title.includes("Скачивание"), "заголовок про скачивание");
  assert(m.note.includes("игнорируются"), "note про игнор повторных кликов");
  assertEq(m.actions.length, 0);
});

test("popover: neutral (ошибка фида) → error текст + Повторить проверку", () => {
  const m = popoverModel({ state: "neutral", check: feedErrCheck, status: okStatus });
  assert(m.error.length > 0, "error не пуст");
  assert(m.error.includes("latest.json"), "error маппится через mapUpdaterError (404→latest.json)");
  assertEq(m.actions.length, 1);
  assertEq(m.actions[0].id, "check");
});

test("popover: hidden/default → Проверить обновления", () => {
  const m = popoverModel({ state: "hidden", status: okStatus });
  assertEq(m.actions.length, 1);
  assertEq(m.actions[0].id, "check");
});

test("popover: null input безопасен", () => {
  const m = popoverModel(null);
  assert(m.title.length > 0);
  assert(Array.isArray(m.actions));
});

// ===========================================================================
// 6. aria-подписи кнопки
// ===========================================================================

test("aria: available с версией", () => {
  const s = sideButtonAria("available", "0.6.0", null);
  assert(s.includes("0.6.0"), "aria содержит версию");
  assert(s.includes("нажмите"), "aria содержит призыв");
});

test("aria: downloading с процентом", () => {
  const s = sideButtonAria("downloading", "0.6.0", 45);
  assert(s.includes("45%"), "aria содержит процент");
});

test("aria: ready / neutral / default", () => {
  assert(sideButtonAria("ready", "0.6.0").includes("готово к установке"));
  assert(sideButtonAria("neutral").includes("фид недоступен"));
  assertEq(sideButtonAria("hidden"), "Обновления");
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