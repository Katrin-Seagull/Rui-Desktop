// test/updater-logic.mjs — юнит-тесты чистой логики встроенного апдейтера P4.
//
// Запуск (без браузера, без зависимостей):
//   node test/updater-logic.mjs
// Проверено на node v22.24.0 (сервер veiro) и node v24.22.3 (bundled node на ПК).
//
// Покрывает: формат байт, процент прогресса (кламп, неизвестный размер, floor как
// в Rust), фазы updater://progress → статус-строки, подпись прогресс-бара,
// pubDate, маппинг ошибок (зеркало updater.rs::map_updater_error + пустые строки),
// статус update_check_status(), классификацию update_check()/startup-check,
// решение о баннере «доступно обновление».

import {
  formatBytes,
  progressPercent,
  phaseStatusText,
  formatProgressLine,
  formatPubDate,
  mapUpdaterError,
  checkStatusText,
  classifyCheckResult,
  shouldShowUpdateBanner,
} from "../ui/updater-logic.mjs";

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

// ===========================================================================
// 1. formatBytes
// ===========================================================================

test("formatBytes: неизвестный размер — честно «—»", () => {
  assertEq(formatBytes(null), "—");
  assertEq(formatBytes(undefined), "—");
  assertEq(formatBytes(NaN), "—");
  assertEq(formatBytes(Infinity), "—");
  assertEq(formatBytes(-1), "—");
  assertEq(formatBytes("123"), "—"); // строка — не размер, не притворяемся
});

test("formatBytes: байты и килобайты", () => {
  assertEq(formatBytes(0), "0 Б");
  assertEq(formatBytes(512), "512 Б");
  assertEq(formatBytes(1023), "1023 Б");
  assertEq(formatBytes(1024), "1,0 КБ");
  assertEq(formatBytes(1536), "1,5 КБ");
});

test("formatBytes: мегабайты и гигабайты", () => {
  assertEq(formatBytes(1048576), "1,0 МБ");
  assertEq(formatBytes(1572864), "1,5 МБ");
  assertEq(formatBytes(12345678), "11,8 МБ");
  assertEq(formatBytes(1073741824), "1,0 ГБ");
  assertEq(formatBytes(3221225472), "3,0 ГБ");
});

// ===========================================================================
// 2. progressPercent (зеркало updater.rs::progress_percent)
// ===========================================================================

test("progressPercent: базовая математика и floor как в Rust", () => {
  assertEq(progressPercent(50, 100), 50);
  assertEq(progressPercent(0, 100), 0);
  assertEq(progressPercent(100, 100), 100);
  assertEq(progressPercent(1, 3), 33); // Rust: 1*100/3 = 33 (целочисленно)
  assertEq(progressPercent(2, 3), 66);
  assertEq(progressPercent(99.9, 100), 99); // floor, не округление
});

test("progressPercent: кламп и отрицательные", () => {
  assertEq(progressPercent(150, 100), 100); // received > total — кламп
  assertEq(progressPercent(-5, 100), 0);
});

test("progressPercent: неизвестный/нулевой размер — null", () => {
  assertEq(progressPercent(10, null), null);
  assertEq(progressPercent(10, undefined), null);
  assertEq(progressPercent(10, 0), null); // деление на ноль
  assertEq(progressPercent(null, 100), null);
  assertEq(progressPercent("a", 100), null);
  assertEq(progressPercent(10, "100"), null); // строка — не число
  assertEq(progressPercent(10, NaN), null);
});

// ===========================================================================
// 3. phaseStatusText (фазы updater://progress)
// ===========================================================================

test("phaseStatusText: started и progress с процентом", () => {
  assertEq(phaseStatusText("started", { version: "0.5.0" }), "Скачиваю обновление v0.5.0…");
  const s = phaseStatusText("progress", { version: "0.5.0", receivedBytes: 37, totalBytes: 100 });
  assertEq(s, "Скачиваю v0.5.0 (37%)…");
});

test("phaseStatusText: progress без известного размера — «получено N»", () => {
  const s = phaseStatusText("progress", { version: "0.5.0", receivedBytes: 12345678, totalBytes: null });
  assert(s.includes("получено 11,8 МБ"), "есть формат байт: " + s);
  assert(!s.includes("%"), "без процента при неизвестном размере: " + s);
});

test("phaseStatusText: downloaded, cached, installing", () => {
  const d = phaseStatusText("downloaded", { version: "0.5.0", receivedBytes: 1048576 });
  assert(d.includes("скачано"), "downloaded: " + d);
  assert(d.includes("проверяю подпись"), "downloaded честно про подпись: " + d);
  const c = phaseStatusText("cached", { version: "0.5.0" });
  assertEq(c, "Обновление v0.5.0 готово к установке");
  const i = phaseStatusText("installing", { version: "0.5.0" });
  assert(i.includes("Устанавливаю"), "installing: " + i);
  assert(i.includes("перезапустится"), "installing про рестарт: " + i);
});

test("phaseStatusText: без версии и неизвестная фаза — честно", () => {
  assertEq(phaseStatusText("started", {}), "Скачиваю обновление…");
  const u = phaseStatusText("weird-phase", {});
  assert(u.includes("weird-phase"), "неизвестная фаза видна: " + u);
  assertEq(phaseStatusText(null, {}), "Ожидаю событие апдейтера…");
  assertEq(phaseStatusText("", {}), "Ожидаю событие апдейтера…");
});

// ===========================================================================
// 4. formatProgressLine
// ===========================================================================

test("formatProgressLine: размер известен — «из» и процент", () => {
  const s = formatProgressLine({ receivedBytes: 12345678, totalBytes: 45678910 });
  assertEq(s, "11,8 МБ из 43,6 МБ (27%)");
});

test("formatProgressLine: размер неизвестен — «получено»", () => {
  assertEq(formatProgressLine({ receivedBytes: 12345678, totalBytes: null }), "получено 11,8 МБ");
  assertEq(formatProgressLine({}), "получено —");
});

// ===========================================================================
// 5. formatPubDate
// ===========================================================================

test("formatPubDate: ISO и chrono-формат бэкенда", () => {
  assertEq(formatPubDate("2026-12-27T15:13:00Z"), "27.12.2026");
  assertEq(formatPubDate("2026-12-27 15:13:00 +00:00"), "27.12.2026"); // chrono Display
  assertEq(formatPubDate("2026-01-05T00:00:00Z"), "05.01.2026");
});

test("formatPubDate: пусто и мусор", () => {
  assertEq(formatPubDate(null), "—");
  assertEq(formatPubDate(""), "—");
  assertEq(formatPubDate("   "), "—");
  assertEq(formatPubDate("garbage"), "garbage"); // честно: как есть
});

// ===========================================================================
// 6. mapUpdaterError (зеркало updater.rs::map_updater_error)
// ===========================================================================

test("mapUpdaterError: 404/release not found — фид не опубликован", () => {
  const m1 = mapUpdaterError("release not found for target windows-x86_64");
  assert(m1.includes("latest.json ещё не опубликован"), "404-ветка раньше target-ветки: " + m1);
  const m2 = mapUpdaterError("HTTP status client error (404)");
  assert(m2.includes("latest.json ещё не опубликован"), m2);
});

test("mapUpdaterError: подпись/pubkey/minisign", () => {
  assert(mapUpdaterError("invalid signature").includes("Ошибка проверки подписи"), "signature");
  assert(mapUpdaterError("pubkey mismatch").includes("Ошибка проверки подписи"), "pubkey");
  assert(mapUpdaterError("bad public key").includes("Ошибка проверки подписи"), "public key");
  assert(mapUpdaterError("minisign verify failed").includes("Ошибка проверки подписи"), "minisign");
});

test("mapUpdaterError: target, not found, insecure, фолбэк", () => {
  assert(mapUpdaterError("target not found in manifest").includes("нет записи для платформы"), "target");
  assert(mapUpdaterError("something not found").includes("latest.json ещё не опубликован"), "not found");
  assert(mapUpdaterError("insecure transport protocol").includes("https"), "insecure");
  const fb = mapUpdaterError("connection refused");
  assert(fb.includes("connection refused"), "фолбэк сохраняет исходный текст: " + fb);
});

test("mapUpdaterError: пустые строки и null — честный текст, не хвост с пустотой", () => {
  assertEq(mapUpdaterError(""), "Неизвестная ошибка апдейтера (пустой текст ошибки)");
  assertEq(mapUpdaterError("   "), "Неизвестная ошибка апдейтера (пустой текст ошибки)");
  assertEq(mapUpdaterError(null), "Неизвестная ошибка апдейтера (пустой текст ошибки)");
  assertEq(mapUpdaterError(undefined), "Неизвестная ошибка апдейтера (пустой текст ошибки)");
});

// ===========================================================================
// 7. checkStatusText (update_check_status)
// ===========================================================================

test("checkStatusText: не настроен — причина видна", () => {
  const s = checkStatusText({
    configured: false,
    reason: "подпись не настроена: замените plugins.updater.pubkey в tauri.conf.json",
    currentVersion: "0.4.0",
    channel: "stable",
  });
  assert(s.includes("не настроены"), s);
  assert(s.includes("подпись не настроена"), "причина в тексте: " + s);
});

test("checkStatusText: настроен — версия и канал", () => {
  const s = checkStatusText({
    configured: true,
    currentVersion: "0.4.0",
    channel: "stable",
    endpoint: "https://example.com/latest.json",
    pubkeyPresent: true,
  });
  assert(s.includes("настроен"), s);
  assert(s.includes("v0.4.0"), "версия: " + s);
  assert(s.includes("stable"), "канал: " + s);
});

test("checkStatusText: крайние — null и пустая причина", () => {
  assert(checkStatusText(null).includes("не настроены"), "null безопасен");
  const s = checkStatusText({ configured: false, currentVersion: "0.4.0" });
  assert(s.includes("апдейтер не настроен"), "фолбэк-причина: " + s);
});

// ===========================================================================
// 8. classifyCheckResult (update_check / startup-check)
// ===========================================================================

test("classifyCheckResult: доступно обновление", () => {
  const r = classifyCheckResult({
    ok: true, available: true, currentVersion: "0.4.0", version: "0.5.0",
    message: "Доступно обновление v0.5.0 (сейчас v0.4.0)", pubkeyConfigured: true,
  });
  assertEq(r.kind, "available");
  assert(r.text.includes("v0.5.0"), r.text);
});

test("classifyCheckResult: последняя версия", () => {
  const r = classifyCheckResult({
    ok: true, available: false, currentVersion: "0.5.0",
    message: "Установлена последняя версия v0.5.0", pubkeyConfigured: true,
  });
  assertEq(r.kind, "up-to-date");
  assert(r.text.includes("последняя версия"), r.text);
});

test("classifyCheckResult: подпись не настроена — not-configured (серая карточка)", () => {
  const r = classifyCheckResult({
    ok: false, available: false, currentVersion: "0.4.0",
    message: "подпись не настроена: замените plugins.updater.pubkey", pubkeyConfigured: false,
  });
  assertEq(r.kind, "not-configured");
  assert(r.text.includes("подпись не настроена"), r.text);
});

test("classifyCheckResult: ошибка фида — feed-error (красная карточка)", () => {
  const r = classifyCheckResult({
    ok: false, available: false, currentVersion: "0.4.0",
    message: "Фид обновлений пуст или недоступен: latest.json ещё не опубликован",
    error: "release not found", pubkeyConfigured: true,
  });
  assertEq(r.kind, "feed-error");
});

test("classifyCheckResult: без message маппим error; null безопасен", () => {
  const r = classifyCheckResult({ ok: false, available: false, error: "invalid signature", pubkeyConfigured: true });
  assertEq(r.kind, "feed-error");
  assert(r.text.includes("Ошибка проверки подписи"), "error смаплен: " + r.text);
  const n = classifyCheckResult(null);
  assert(n.kind === "not-configured" || n.kind === "feed-error", "null даёт честный kind: " + n.kind);
  assert(n.text.length > 0, "null даёт текст");
});

// ===========================================================================
// 9. shouldShowUpdateBanner
// ===========================================================================

test("shouldShowUpdateBanner: обновление есть — баннер", () => {
  assert(shouldShowUpdateBanner({
    ok: true, available: true, currentVersion: "0.4.0", version: "0.5.0", pubkeyConfigured: true,
  }), "available → true");
});

test("shouldShowUpdateBanner: та же версия / нет обновления / не настроен — нет баннера", () => {
  assert(!shouldShowUpdateBanner({ ok: true, available: true, currentVersion: "0.5.0", version: "0.5.0", pubkeyConfigured: true }), "та же версия");
  assert(!shouldShowUpdateBanner({ ok: true, available: false, currentVersion: "0.5.0", pubkeyConfigured: true }), "нет обновления");
  assert(!shouldShowUpdateBanner({ ok: false, available: false, pubkeyConfigured: false }), "не настроен");
  assert(!shouldShowUpdateBanner({ ok: true, available: true, currentVersion: "0.4.0", pubkeyConfigured: true }), "без version");
  assert(!shouldShowUpdateBanner({ ok: true, available: true, currentVersion: "0.4.0", version: "0.5.0", pubkeyConfigured: false }), "без pubkey");
  assert(!shouldShowUpdateBanner(null), "null безопасен");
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