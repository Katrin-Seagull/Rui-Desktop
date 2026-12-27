// updater-logic.mjs — чистая логика встроенного апдейтера P4 (Rui Desktop).
//
// БЕЗ DOM, БЕЗ Tauri, БЕЗ window — только чистые функции. Это позволяет покрыть
// всю нетривиальную логику юнит-тестами (test/updater-logic.mjs), которые гоняются
// и на сервере (node22), и на ПК (bundled node), без браузера и без сборки Tauri.
//
// ui/updater.js — тонкая браузерная обёртка: мост к Rust-командам
// (window.__TAURI__.core.invoke, тот же паттерн, что в hands.html), события
// updater://progress и updater://startup-check, DOM.
//
// Контракт бэкенда: docs/Обновления P4.md §2 (agent-18, commit 8f75c8b):
//   update_check_status() → {configured, reason?, currentVersion, channel, endpoint, pubkeyPresent}
//   update_check()        → {ok, available, currentVersion, version?, notes?, pubDate?, message, error?, pubkeyConfigured}
//   update_download()     → {ok, version, sizeBytes} | ошибка строкой
//   update_install()      → {ok, version, message} | ошибка строкой
//   updater://progress    → {phase, version, receivedBytes, totalBytes, percent?}
//   updater://startup-check → формат update_check()

// ---------------------------------------------------------------------------
// 1. Форматирование байт («Б/КБ/МБ/ГБ», запятая как разделитель — ru-RU)
// ---------------------------------------------------------------------------

function fmtNum1(x) {
  return (Math.round(x * 10) / 10).toFixed(1).replace(".", ",");
}

/**
 * Человекочитаемый размер в байтах. Не-число/отрицательное/Infinity — честно «—»
 * (UI не должен притворяться, что размер известен, если его нет).
 *
 * @param {number|null|undefined} n размер в байтах
 * @returns {string} например «512 Б», «1,5 МБ», «3,0 ГБ», «—»
 */
export function formatBytes(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return Math.round(n) + " Б";
  const kb = n / 1024;
  if (kb < 1024) return fmtNum1(kb) + " КБ";
  const mb = kb / 1024;
  if (mb < 1024) return fmtNum1(mb) + " МБ";
  return fmtNum1(mb / 1024) + " ГБ";
}

// ---------------------------------------------------------------------------
// 2. Процент прогресса (зеркало updater.rs::progress_percent)
// ---------------------------------------------------------------------------

function toNum(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Процент 0..100 по receivedBytes/totalBytes. null — если размер неизвестен
 * (totalBytes null/0/не-число) или receivedBytes не-число. received может
 * превышать total (запас) — клампим до 100; отрицательные — до 0.
 * Целочисленное деление (floor), как в Rust-бэкенде.
 *
 * @param {number|null|undefined} receivedBytes
 * @param {number|null|undefined} totalBytes
 * @returns {number|null}
 */
export function progressPercent(receivedBytes, totalBytes) {
  const got = toNum(receivedBytes);
  const total = toNum(totalBytes);
  if (got == null || total == null || total <= 0) return null;
  const pct = Math.floor((got / total) * 100);
  if (pct < 0) return 0;
  if (pct > 100) return 100;
  return pct;
}

// ---------------------------------------------------------------------------
// 3. Фаза → человекочитаемый статус-строка
// ---------------------------------------------------------------------------

/**
 * Статус-строка для события updater://progress по фазе.
 * Фазы бэкенда: started → progress* → downloaded → cached → installing.
 * Неизвестная фаза — честно показываем её имя, а не молчим.
 *
 * @param {string} phase
 * @param {{version?:string, receivedBytes?:number, totalBytes?:number}} [ev]
 * @returns {string}
 */
export function phaseStatusText(phase, ev) {
  const e = ev || {};
  const v = e.version != null && String(e.version).trim() ? " v" + String(e.version).trim() : "";
  switch (String(phase == null ? "" : phase)) {
    case "started":
      return "Скачиваю обновление" + v + "…";
    case "progress": {
      const pct = progressPercent(e.receivedBytes, e.totalBytes);
      if (pct != null) return "Скачиваю" + v + " (" + pct + "%)…";
      return "Скачиваю" + v + " (получено " + formatBytes(e.receivedBytes) + ")…";
    }
    case "downloaded":
      // Подпись проверяется плагином внутри download() после этого события —
      // формулировка честная: скачано, проверка ещё идёт.
      return "Обновление" + v + " скачано (" + formatBytes(e.receivedBytes) + "), проверяю подпись…";
    case "cached":
      return "Обновление" + v + " готово к установке";
    case "installing":
      return "Устанавливаю" + v + "… приложение перезапустится после завершения инсталлятора";
    default:
      return phase != null && String(phase).trim()
        ? "Статус апдейтера: " + String(phase).trim()
        : "Ожидаю событие апдейтера…";
  }
}

/**
 * Подпись прогресс-бара: «11,8 МБ из 43,6 МБ (27%)» или «получено 11,8 МБ»,
 * если общий размер неизвестен.
 *
 * @param {{receivedBytes?:number, totalBytes?:number}} [ev]
 * @returns {string}
 */
export function formatProgressLine(ev) {
  const e = ev || {};
  const pct = progressPercent(e.receivedBytes, e.totalBytes);
  const got = formatBytes(e.receivedBytes);
  const total = formatBytes(e.totalBytes);
  if (pct != null && total !== "—") return got + " из " + total + " (" + pct + "%)";
  if (pct != null) return got + " (" + pct + "%)";
  return "получено " + got;
}

// ---------------------------------------------------------------------------
// 4. Дата публикации фида
// ---------------------------------------------------------------------------

/**
 * pubDate из latest.json/плагина к «ДД.ММ.ГГГГ». Бэкенд отдаёт либо ISO
 * («2026-12-27T15:13:00Z»), либо Display chrono («2026-12-27 15:13:00 +00:00») —
 * оба начинаются с ГГГГ-ММ-ДД. Нераспознанный текст отдаём как есть (честно),
 * пусто/null — «—».
 *
 * @param {string|null|undefined} pubDate
 * @returns {string}
 */
export function formatPubDate(pubDate) {
  if (pubDate == null) return "—";
  const s = String(pubDate).trim();
  if (!s) return "—";
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[3] + "." + m[2] + "." + m[1];
  return s;
}

// ---------------------------------------------------------------------------
// 5. Маппинг ошибок апдейтера (зеркало updater.rs::map_updater_error)
// ---------------------------------------------------------------------------

/**
 * Человекочитаемый текст ошибки update_* по строке ошибки бэкенда.
 * Порядок веток как в Rust: специфичные («release not found» содержит «target»)
 * раньше общих. Пустой текст ошибки — отдельный честный ответ, а не хвост
 * «Фид недоступен или ошибка апдейтера: » с пустотой.
 *
 * @param {string|null|undefined} err
 * @returns {string}
 */
export function mapUpdaterError(err) {
  const raw = err == null ? "" : String(err);
  if (!raw.trim()) return "Неизвестная ошибка апдейтера (пустой текст ошибки)";
  const e = raw.toLowerCase();
  if (e.includes("release not found") || e.includes("404")) {
    return "Фид обновлений пуст или недоступен: latest.json ещё не опубликован (нужен первый релиз по тегу — шаг (г) в docs/Обновления P4.md)";
  }
  if (e.includes("signature") || e.includes("pubkey") || e.includes("public key") || e.includes("minisign")) {
    return "Ошибка проверки подписи: артефакт не подписан вашим ключом или pubkey в tauri.conf.json не совпадает с приватным ключом, которым собрана сборка";
  }
  if (e.includes("target")) {
    return "В манифесте обновлений нет записи для платформы этого приложения (проверьте platforms в latest.json)";
  }
  if (e.includes("not found")) {
    return "Фид обновлений пуст или недоступен: latest.json ещё не опубликован (нужен первый релиз по тегу — шаг (г) в docs/Обновления P4.md)";
  }
  if (e.includes("https") || e.includes("insecure")) {
    return "Небезопасный транспорт: endpoint и URL обновления должны использовать https";
  }
  return "Фид недоступен или ошибка апдейтера: " + raw;
}

// ---------------------------------------------------------------------------
// 6. Статус апдейтера (update_check_status)
// ---------------------------------------------------------------------------

/**
 * Статус-строка по результату update_check_status(). До подстановки pubkey
 * апдейтер честно выключен — текст это отражает, а не «всё хорошо».
 *
 * @param {{configured?:boolean, reason?:string, currentVersion?:string, channel?:string}|null} status
 * @returns {string}
 */
export function checkStatusText(status) {
  const s = status || {};
  if (!s.configured) {
    const reason = s.reason != null && String(s.reason).trim() ? String(s.reason).trim() : "апдейтер не настроен";
    return "Обновления не настроены: " + reason;
  }
  const ver = s.currentVersion ? " v" + s.currentVersion : "";
  return "Апдейтер настроен (канал: " + (s.channel || "stable") + ", текущая версия" + ver + ")";
}

// ---------------------------------------------------------------------------
// 7. Классификация результата update_check() / updater://startup-check
// ---------------------------------------------------------------------------

/**
 * Результат проверки: kind + текст для UI.
 *   available      — есть обновление (ok && available)
 *   up-to-date     — установлена последняя версия (ok && !available)
 *   not-configured — апдейтер не настроен (нет pubkey/endpoint) — серая карточка
 *   feed-error     — ошибка фида/сети/подписи — красная карточка с retry
 * Бэкенд кладёт человекочитаемый текст в message; если его нет — маппим error.
 *
 * @param {{ok?:boolean, available?:boolean, currentVersion?:string, version?:string, message?:string, error?:string, pubkeyConfigured?:boolean}|null} res
 * @returns {{kind: "available"|"up-to-date"|"not-configured"|"feed-error", text: string}}
 */
export function classifyCheckResult(res) {
  const r = res || {};
  if (r.ok && r.available) {
    return { kind: "available", text: (r.message && String(r.message).trim()) || ("Доступно обновление v" + (r.version || "?")) };
  }
  if (r.ok && !r.available) {
    return { kind: "up-to-date", text: (r.message && String(r.message).trim()) || ("Установлена последняя версия v" + (r.currentVersion || "?")) };
  }
  const text = (r.message && String(r.message).trim()) ? String(r.message).trim() : mapUpdaterError(r.error);
  const notConfigured = r.pubkeyConfigured === false || /не настроен/i.test(text);
  return { kind: notConfigured ? "not-configured" : "feed-error", text };
}

/**
 * Решение: показывать ли баннер «доступно обновление» по событию startup-check.
 * Условие (как в постановке задачи): available && pubkey настроен && версия
 * отличается от текущей. available=true на бэкенде возможен только при
 * configured=true (иначе ранний возврат ok=false), но проверки защитные.
 *
 * @param {object|null} res формат update_check()
 * @returns {boolean}
 */
export function shouldShowUpdateBanner(res) {
  const r = res || {};
  if (!r.ok || !r.available) return false;
  if (r.pubkeyConfigured === false) return false;
  const v = r.version == null ? "" : String(r.version).trim();
  const cur = r.currentVersion == null ? "" : String(r.currentVersion).trim();
  if (!v) return false;
  if (v === cur) return false; // то же самое, что текущая версия — не обновление
  return true;
}