// side-update-logic.mjs — чистая логика сайд-кнопки обновлений P4 (Rui Desktop).
//
// БЕЗ DOM, БЕЗ Tauri, БЕЗ window — только чистые функции. Покрыта юнит-тестами
// (test/side-update-logic.mjs), которые гоняются и на сервере (node22), и на ПК
// (bundled node), без браузера и без сборки Tauri.
//
// ui/side-update.js — тонкая браузерная обёртка: мост к Rust-командам
// (window.__TAURI__.core.invoke), события updater://progress и
// updater://startup-check, периодическая проверка, visibilitychange, DOM
// сайд-кнопки и поповера.
//
// ЛОГИКА НЕ ДУБЛИРУЕТСЯ: проценты прогресса, фазы, pubDate, формат байт,
// статус апдейтера и маппинг ошибок импортируются из ./updater-logic.mjs
// (те же функции, что использует карточка «Обновления» в hands.html).
//
// Контракт бэкенда: docs/Обновления P4.md §2 (agent-18, commit 8f75c8b):
//   update_check_status() → {configured, reason?, currentVersion, channel, endpoint, pubkeyPresent}
//   update_check()        → {ok, available, currentVersion, version?, notes?, pubDate?, message, error?, pubkeyConfigured}
//   update_download()     → {ok, version, sizeBytes} | ошибка строкой
//   update_install()      → {ok, version, message} | ошибка строкой
//   updater://progress    → {phase, version, receivedBytes, totalBytes, percent?}
//   updater://startup-check → формат update_check()
//
// UX-решение по требованию Екатерины («только стало доступно и появилась
// кнопочка сбоку. подсветилась»): сайд-кнопка — это сигнал-механизм, а не
// постоянный элемент. Она СКРЫТА, когда делать нечего (апдейтер не настроен /
// обновлений нет / ещё не проверяли), и ПОЯВЛЯЕТСЯ с подсветкой, когда есть
// обновление. После перехода в «актуально» гаснет через FADE_MS (см. ниже).

import {
  progressPercent,
  phaseStatusText,
  formatPubDate,
  formatBytes,
  checkStatusText,
  mapUpdaterError,
} from "./updater-logic.mjs";

// ---------------------------------------------------------------------------
// 0. Константы-настройки (интервалы/дебаунс — вынесены сюда, чтобы тесты и
//    обёртка использовали одни и те же значения)
// ---------------------------------------------------------------------------

/** Периодическая проверка фида: раз в 30 минут (требование задачи). */
export const CHECK_INTERVAL_MS = 30 * 60 * 1000;
/** Сколько кнопка остаётся видимой (нейтральной) после перехода в «актуально», мс. */
export const FADE_MS = 8000;
/** Дебаунс проверки по visibilitychange: не чаще раза в N мс (защита от дребезга). */
export const VISIBILITY_DEBOUNCE_MS = 60 * 1000;

// ---------------------------------------------------------------------------
// 1. Решение о показе сайд-кнопки (ядро задачи)
// ---------------------------------------------------------------------------

/**
 * Внутреннее состояние сайд-кнопки по снимку состояния апдейтера.
 *
 * States:
 *   hidden      — не рисовать кнопку (мусора не показываем): апдейтер не настроен,
 *                 обновлений нет, ещё не проверяли.
 *   available   — есть обновление: кнопка появляется/подсвечивается (pulse/glow +
 *                 бейдж с номером версии).
 *   downloading — идёт скачивание: прогресс-кольцо/полоса на кнопке.
 *   ready       — скачано и проверено: кнопка в «готово к установке» виде.
 *   neutral     — ошибка фида: нейтральное состояние БЕЗ мигания (см. п.4).
 *
 * Честные гейты (в этом порядке):
 *   1) апдейтер не настроен (configured=false ИЛИ pubkeyPresent=false) → hidden.
 *      Это состояние «подпись не настроена» — документируется в отчёте, но
 *      пользователю мусора не показываем (кнопка не появляется).
 *   2) фаза downloading → downloading (приоритет над результатом проверки: скачивание важнее).
 *   3) есть скачанное обновление (downloaded.version) → ready.
 *   4) available && pubkeyConfigured !== false && version ≠ currentVersion → available.
 *   5) ошибка фида (check.ok === false) → neutral (без мигания).
 *   6) иначе (актуально / ещё не проверяли) → hidden.
 *
 * @param {object} input
 * @param {object|null} [input.status]     результат update_check_status()
 * @param {object|null} [input.check]      последний результат update_check()/startup-check
 * @param {string}      [input.phase]      idle | checking | downloading | installing
 * @param {object|null} [input.downloaded] {version, sizeBytes} после успешного update_download()
 * @returns {{state: "hidden"|"available"|"downloading"|"ready"|"neutral", reason: string, version?: string}}
 */
export function decideSideButtonState(input) {
  const { status, check, phase, downloaded } = input || {};

  // 1) Апдейтер не настроен — честно скрыты (подпись не настроена = мусора нет).
  if (!status || status.configured === false || status.pubkeyPresent === false) {
    return { state: "hidden", reason: "not-configured" };
  }

  // 2) Идёт скачивание — прогресс на кнопке (приоритет над результатом проверки).
  if (phase === "downloading") {
    return { state: "downloading", reason: "downloading" };
  }

  // 3) Скачано и проверено — готово к установке.
  const dv = downloaded && downloaded.version != null ? String(downloaded.version).trim() : "";
  if (dv) {
    return { state: "ready", reason: "ready", version: dv };
  }

  // 4) Есть обновление: available && pubkey настроен && версия отличается от текущей.
  if (check && check.ok && check.available && check.pubkeyConfigured !== false) {
    const v = check.version == null ? "" : String(check.version).trim();
    const cur = check.currentVersion == null ? "" : String(check.currentVersion).trim();
    if (v && v !== cur) {
      return { state: "available", reason: "available", version: v };
    }
  }

  // 5) Ошибка фида/сети/подписи — нейтрально, без мигания (не прячем и не пугаем).
  if (check && check.ok === false) {
    return { state: "neutral", reason: "feed-error" };
  }

  // 6) Актуально / ещё не проверяли — скрыты (кнопка-сигнал появляется только на событие).
  return { state: "hidden", reason: check && check.ok && !check.available ? "up-to-date" : "no-check-yet" };
}

/**
 * States, в которых кнопка реально видна пользователю (рисует DOM).
 * neutral формально «виден», но обёртка показывает его только если кнопка уже
 * была видна раньше (ошибка фида не должна ронять кнопку на экран из ниоткуда).
 *
 * @param {string} state
 * @returns {boolean}
 */
export function isSideButtonVisibleState(state) {
  return state === "available" || state === "downloading" || state === "ready";
}

/**
 * Нужно ли «погасить» кнопку с задержкой: был виден (available/downloading/ready/
 * neutral) → стал hidden. Тогда обёртка держит кнопку нейтральной ещё FADE_MS
 * и только потом убирает (требование «гаснет через N секунд»).
 *
 * @param {string} prevState
 * @param {string} nextState
 * @returns {boolean}
 */
export function shouldFadeOut(prevState, nextState) {
  const wasVisible =
    prevState === "available" ||
    prevState === "downloading" ||
    prevState === "ready" ||
    prevState === "neutral";
  return wasVisible && nextState === "hidden";
}

// ---------------------------------------------------------------------------
// 2. Состояние кнопки по фазам прогресса (updater://progress)
// ---------------------------------------------------------------------------

/**
 * Данные прогресс-кольца/полосы на кнопке по событию updater://progress.
 * Процент: сначала percent из события (бэкенд считает через updater::progress_percent),
 * иначе свой расчёт той же функцией progressPercent из updater-logic.mjs.
 *
 * @param {{phase?:string, version?:string, receivedBytes?:number, totalBytes?:number, percent?:number}|null} ev
 * @returns {{percent: number|null, indeterminate: boolean, label: string, version: string}}
 */
export function progressButtonState(ev) {
  const e = ev || {};
  let pct =
    typeof e.percent === "number" && Number.isFinite(e.percent)
      ? Math.max(0, Math.min(100, Math.round(e.percent)))
      : progressPercent(e.receivedBytes, e.totalBytes);
  if (pct != null) pct = Math.max(0, Math.min(100, pct));
  return {
    percent: pct,
    indeterminate: pct == null,
    label: phaseStatusText(e.phase || "started", e),
    version: e.version == null ? "" : String(e.version).trim(),
  };
}

// ---------------------------------------------------------------------------
// 3. Периодическая проверка: интервал + дебаунс (чистая логика под мок-таймеры)
// ---------------------------------------------------------------------------

/**
 * Надо ли запускать периодическую проверку update_check() прямо сейчас.
 * Дебаунс: если проверка уже идёт (busy) — не стартуем вторую. Если ещё не
 * проверяли (lastCheckAt == null) — можно сразу. Иначе — не чаще intervalMs.
 *
 * @param {object} p
 * @param {number|null} p.lastCheckAt timestamp последней попытки (ms) или null
 * @param {number}      p.now         текущий timestamp (ms)
 * @param {number}      [p.intervalMs] интервал (по умолчанию CHECK_INTERVAL_MS)
 * @param {boolean}     [p.busy]      идёт ли проверка/скачивание сейчас
 * @returns {boolean}
 */
export function shouldRunPeriodicCheck(p) {
  const { lastCheckAt, now, busy } = p || {};
  if (busy) return false; // дебаунс: проверка уже идёт — вторую не запускаем
  const interval =
    typeof p.intervalMs === "number" && p.intervalMs > 0 ? p.intervalMs : CHECK_INTERVAL_MS;
  if (lastCheckAt == null) return true; // ещё не проверяли
  if (typeof now !== "number" || !Number.isFinite(now)) return false;
  return now - lastCheckAt >= interval;
}

/**
 * Надо ли запускать проверку по возврату фокуса окна (visibilitychange),
 * с дебаунсом VISIBILITY_DEBOUNCE_MS, чтобы дребезг переключения вкладок/окон
 * не спамил фид. busy — тоже блокирует.
 *
 * @param {object} p
 * @param {number|null} p.lastCheckAt
 * @param {number}      p.now
 * @param {boolean}     [p.busy]
 * @returns {boolean}
 */
export function shouldCheckOnFocus(p) {
  const { lastCheckAt, now, busy } = p || {};
  if (busy) return false;
  if (lastCheckAt == null) return true;
  if (typeof now !== "number" || !Number.isFinite(now)) return false;
  return now - lastCheckAt >= VISIBILITY_DEBOUNCE_MS;
}

// ---------------------------------------------------------------------------
// 4. Тексты поповера (чистая сборка модели для рендера в side-update.js)
// ---------------------------------------------------------------------------

/**
 * Модель содержимого поповера сайд-кнопки. Переиспользует formatPubDate,
 * formatBytes, checkStatusText, mapUpdaterError из updater-logic.mjs — без
 * дублирования маппинга ошибок.
 *
 * @param {object} input
 * @param {string}      input.state      состояние из decideSideButtonState
 * @param {object|null} [input.check]    последний результат update_check()
 * @param {object|null} [input.downloaded] {version, sizeBytes}
 * @param {object|null} [input.status]   результат update_check_status()
 * @param {object|null} [input.progress] последнее событие updater://progress
 * @returns {{title:string, subtitle:string, notes:string, error:string, pubDate:string, size:string, actions:Array, note:string}}
 */
export function popoverModel(input) {
  const { state, check, downloaded, status, progress } = input || {};
  const c = check || {};
  const d = downloaded || {};
  const s = status || {};
  const base = {
    title: "Обновления",
    subtitle: "",
    notes: "",
    error: "",
    pubDate: "",
    size: "",
    actions: [],
    note: "",
  };

  if (state === "available") {
    return {
      ...base,
      title: "Доступно обновление v" + (c.version || "?"),
      subtitle:
        "Текущая версия: v" + (c.currentVersion || "—") +
        " · Опубликовано: " + formatPubDate(c.pubDate),
      pubDate: formatPubDate(c.pubDate),
      notes: c.notes != null ? String(c.notes) : "",
      actions: [
        { id: "download", label: "Скачать", primary: true },
        { id: "install", label: "Установить", primary: false, disabled: true, title: "Сначала скачайте обновление" },
      ],
    };
  }

  if (state === "ready") {
    return {
      ...base,
      title: "Обновление v" + (d.version || "?") + " скачано",
      subtitle: "Размер: " + formatBytes(d.sizeBytes) + " — готово к установке.",
      size: formatBytes(d.sizeBytes),
      notes: c.notes != null ? String(c.notes) : "",
      actions: [{ id: "install", label: "Установить", primary: true }],
    };
  }

  if (state === "downloading") {
    const pb = progressButtonState(progress);
    return {
      ...base,
      title: "Скачивание обновления" + (pb.version ? " v" + pb.version : "") + "…",
      subtitle: pb.indeterminate ? "Размер неизвестен — идёт загрузка…" : "Получено " + pb.percent + "%",
      note: "Скачивание уже идёт — повторные клики игнорируются. Отмена не реализована в v1.",
      actions: [],
    };
  }

  if (state === "neutral") {
    // Ошибка фида: показываем честный текст (mapUpdaterError) и retry.
    const errText =
      (c.message && String(c.message).trim()) ? String(c.message).trim() : mapUpdaterError(c.error);
    return {
      ...base,
      title: "Обновления",
      subtitle: checkStatusText(s),
      error: errText,
      actions: [{ id: "check", label: "Повторить проверку", primary: true }],
    };
  }

  // hidden / прочее — поповер обычно не открывается, но модель отдаём честную.
  return {
    ...base,
    title: "Обновления",
    subtitle: checkStatusText(s),
    actions: [{ id: "check", label: "Проверить обновления", primary: true }],
  };
}

/**
 * Title/aria-подпись самой кнопки (для тултипа и скринридеров).
 *
 * @param {string} state
 * @param {string} [version]
 * @param {number|null} [percent]
 * @returns {string}
 */
export function sideButtonAria(state, version, percent) {
  const v = version ? " v" + version : "";
  switch (state) {
    case "available":
      return "Доступно обновление" + v + " — нажмите, чтобы открыть действия";
    case "downloading":
      return "Скачивание обновления" + v + (percent != null ? " (" + percent + "%)" : "") + "…";
    case "ready":
      return "Обновление" + v + " готово к установке";
    case "neutral":
      return "Обновления — фид недоступен, нажмите чтобы проверить";
    default:
      return "Обновления";
  }
}