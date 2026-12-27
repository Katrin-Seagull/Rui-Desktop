// updater.js — тонкая браузерная обёртка встроенного апдейтера P4 (Rui Desktop).
//
// Вся проверяемая логика (проценты, фазы, тексты ошибок, классификация, решение
// о баннере) — в ./updater-logic.mjs и покрыта юнит-тестами (test/updater-logic.mjs).
// Здесь — только то, что требует браузера: мост к Rust-командам, события, DOM.
// Подключается из hands.html как <script type="module"> и выставляет
// window.__RUI_UPDATER__ = { refresh, check, state }.
//
// Мост — тот же паттерн, что в hands.html: window.__TAURI__.core.invoke через
// обёртку invoke() → {ok, data} | {ok:false, error}. События —
// window.__TAURI__.event.listen (capabilities: core:default даёт event:default).
// Если событийный мост недоступен — честная деградация: команды работают по
// кнопке, прогресс-бар не обновляется (об этом сказано в карточке).
//
// Контракт бэкенда: docs/Обновления P4.md §2. До подстановки pubkey апдейтер
// честно выключен (configured=false, «подпись не настроена…») — UI показывает
// это серой карточкой и не притворяется, что установка возможна.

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
} from "./updater-logic.mjs";

// ---------------------------------------------------------------------------
// Мост к Rust (паттерн hands.html)
// ---------------------------------------------------------------------------

const hasBridge = !!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
const hasEvents = !!(window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.event.listen);

async function invoke(name, args) {
  if (!hasBridge) return { ok: false, error: "Мост __TAURI__ недоступен: панель работает внутри Rui Desktop" };
  try {
    const data = await window.__TAURI__.core.invoke(name, args || {});
    return { ok: true, data };
  } catch (e) {
    // update_download/update_install возвращают Err(String) — ошибка приходит
    // строкой (не Error.message); hands.html-обёртка это уже учитывает.
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// ---------------------------------------------------------------------------
// Состояние карточки
// ---------------------------------------------------------------------------

// view.kind: loading | error | not-configured | idle | checking |
//            available | up-to-date | check-error | downloading |
//            downloaded | action-error | installing
const state = {
  status: null, // результат update_check_status()
  check: null, // последний результат update_check()/startup-check
  downloaded: null, // {version, sizeBytes} после успешного update_download()
  phase: "idle", // idle | checking | downloading | installing (защита от повторных кликов)
  view: { kind: "loading" },
  bannerShown: false,
  eventsError: null,
};

let card = null;
let body = null;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------------------------------------------------------------------------
// Рендер карточки «Обновления»
// ---------------------------------------------------------------------------

function render() {
  if (!body) return;
  const v = state.view;
  let html = "";
  switch (v.kind) {
    case "loading":
      html = '<div class="loading"><span class="spin"></span>Проверяю настройки апдейтера…</div>';
      break;

    case "error":
      html = '<div class="up-state up-state-err">' + esc(v.text) + "</div>" +
        '<div class="up-actions"><button class="up-btn" id="up-retry">Повторить</button></div>';
      break;

    case "not-configured":
      // Серая карточка: апдейтер честно выключен (нет pubkey/endpoint).
      html = '<div class="up-state up-state-gray">' +
        '<div class="up-state-title">Обновления не настроены</div>' +
        '<div>' + esc(v.text || checkStatusText(state.status)) + "</div>" +
        '<div class="up-muted up-small" style="margin-top:6px">Шаги настройки: docs/Обновления P4.md, §3 (minisign-ключи).</div>' +
        "</div>" +
        '<div class="up-actions"><button class="up-btn" id="up-check">Проверить обновления</button></div>';
      break;

    case "idle": {
      const s = state.status || {};
      html = '<div class="up-kv">' +
        '<div class="up-k">Апдейтер</div><div class="up-v">' + esc(checkStatusText(s)) + "</div>" +
        '<div class="up-k">Текущая версия</div><div class="up-v">v' + esc(s.currentVersion || "—") + "</div>" +
        '<div class="up-k">Endpoint</div><div class="up-v up-muted">' + esc(s.endpoint || "—") + "</div>" +
        "</div>" +
        eventsNote() +
        '<div class="up-actions"><button class="up-btn up-btn-primary" id="up-check">Проверить обновления</button></div>';
      break;
    }

    case "checking":
      html = '<div class="loading"><span class="spin"></span>Проверяем обновления…</div>';
      break;

    case "available": {
      const r = v.res || {};
      html = '<div class="up-state up-state-ok">' +
        '<div class="up-state-title">Доступно обновление v' + esc(r.version || "?") + "</div>" +
        '<div class="up-muted">Текущая версия: v' + esc(r.currentVersion || "—") +
        " · Опубликовано: " + esc(formatPubDate(r.pubDate)) + "</div>" +
        "</div>" +
        (r.notes ? '<div class="up-notes">' + esc(r.notes) + "</div>" : "") +
        '<div class="up-actions">' +
        '<button class="up-btn up-btn-primary" id="up-download">Скачать</button>' +
        '<button class="up-btn" id="up-install" disabled title="Сначала скачайте обновление">Установить</button>' +
        "</div>" +
        eventsNote();
      break;
    }

    case "up-to-date":
      html = '<div class="up-state up-state-ok">' + esc(v.text) + "</div>" +
        '<div class="up-actions"><button class="up-btn" id="up-check">Проверить снова</button></div>' +
        eventsNote();
      break;

    case "check-error":
      html = '<div class="up-state up-state-err">' + esc(v.text) + "</div>" +
        '<div class="up-actions"><button class="up-btn" id="up-check">Повторить проверку</button></div>' +
        eventsNote();
      break;

    case "downloading": {
      const ev = v.ev;
      const pct = ev ? progressPct(ev) : null;
      const width = pct != null ? pct + "%" : "35%";
      const indet = pct == null ? " up-progress-fill-indet" : "";
      html = '<div class="up-state up-state-gray"><div class="up-state-title">' +
        esc(phaseStatusText(ev ? ev.phase : "started", ev || {})) + "</div></div>" +
        '<div class="up-progress">' +
        '<div class="up-progress-track"><div class="up-progress-fill' + indet + '" style="width:' + width + '"></div></div>' +
        '<div class="up-progress-line"><span>' + esc(ev ? formatProgressLine(ev) : "…") + "</span>" +
        "<span>" + (pct != null ? pct + "%" : "размер неизвестен") + "</span></div>" +
        "</div>" +
        '<div class="up-muted up-small" style="margin-top:6px">Скачивание уже идёт — повторные клики игнорируются. Отмена не реализована в v1 (скачивание короткое).</div>' +
        eventsNote();
      break;
    }

    case "downloaded": {
      const info = v.info || {};
      html = '<div class="up-state up-state-ok">' +
        '<div class="up-state-title">Обновление v' + esc(info.version || "?") + " скачано</div>" +
        '<div class="up-muted">Размер: ' + esc(formatBytes(info.sizeBytes)) + " — готово к установке.</div>" +
        "</div>" +
        '<div class="up-actions"><button class="up-btn up-btn-primary" id="up-install">Установить</button></div>' +
        eventsNote();
      break;
    }

    case "action-error":
      html = '<div class="up-state up-state-err">' + esc(v.text) + "</div>" +
        '<div class="up-actions">' +
        (v.action === "install"
          ? '<button class="up-btn up-btn-primary" id="up-install">Повторить установку</button>'
          : '<button class="up-btn up-btn-primary" id="up-download">Скачать снова</button>') +
        "</div>" +
        eventsNote();
      break;

    case "installing":
      html = '<div class="loading"><span class="spin"></span>Устанавливаю… приложение перезапустится после завершения инсталлятора.</div>' +
        (v.message ? '<div class="up-muted up-small" style="margin-top:6px">' + esc(v.message) + "</div>" : "");
      break;

    default:
      html = '<div class="up-muted">Неизвестное состояние карточки обновлений.</div>';
      break;
  }
  body.innerHTML = html;
  wireButtons();
}

function eventsNote() {
  if (!state.eventsError) return "";
  return '<div class="up-muted up-small" style="margin-top:8px">Прогресс скачивания может не обновляться: ' +
    esc(state.eventsError) + ". Кнопки работают.</div>";
}

function progressPct(ev) {
  // Прогресс-процент: сначала percent из события (бэкенд его считает через
  // updater::progress_percent), иначе считаем сами той же функцией из логики.
  if (ev && typeof ev.percent === "number" && Number.isFinite(ev.percent)) {
    return Math.max(0, Math.min(100, Math.round(ev.percent)));
  }
  return ev ? progressPercent(ev.receivedBytes, ev.totalBytes) : null;
}

function wireButtons() {
  const bCheck = $("up-check");
  if (bCheck) bCheck.onclick = () => onCheck();
  const bDownload = $("up-download");
  if (bDownload) bDownload.onclick = () => onDownload();
  const bInstall = $("up-install");
  if (bInstall) bInstall.onclick = () => onInstall();
  const bRetry = $("up-retry");
  if (bRetry) bRetry.onclick = () => loadStatus();
}

// ---------------------------------------------------------------------------
// Действия
// ---------------------------------------------------------------------------

async function loadStatus() {
  state.view = { kind: "loading" };
  render();
  const r = await invoke("update_check_status");
  if (!r.ok) {
    state.view = { kind: "error", text: "Не удалось получить статус апдейтера: " + r.error };
    render();
    return;
  }
  state.status = r.data;
  if (r.data && r.data.configured) {
    state.view = { kind: "idle" };
  } else {
    // Честно: не настроен — серая карточка с причиной, а не «всё хорошо».
    state.view = { kind: "not-configured", text: checkStatusText(r.data) };
  }
  render();
}

async function onCheck() {
  if (state.phase !== "idle") return; // повторный клик во время запроса — no-op
  state.phase = "checking";
  state.view = { kind: "checking" };
  render();
  const r = await invoke("update_check");
  state.phase = "idle";
  if (!r.ok) {
    state.view = { kind: "check-error", text: mapUpdaterError(r.error) };
    render();
    return;
  }
  const res = r.data;
  state.check = res;
  const cls = classifyCheckResult(res);
  if (cls.kind === "available") {
    state.view = { kind: "available", res };
  } else if (cls.kind === "up-to-date") {
    state.view = { kind: "up-to-date", text: cls.text };
  } else if (cls.kind === "not-configured") {
    state.view = { kind: "not-configured", text: cls.text };
  } else {
    state.view = { kind: "check-error", text: cls.text };
  }
  render();
}

async function onDownload() {
  if (state.phase !== "idle") return; // повторный клик во время скачивания — no-op
  if (!state.check || !state.check.available) {
    state.view = { kind: "action-error", action: "download", text: "Сначала выполните проверку обновлений (кнопка «Проверить обновления»)." };
    render();
    return;
  }
  state.phase = "downloading";
  state.view = { kind: "downloading", ev: null };
  render();
  const r = await invoke("update_download");
  state.phase = "idle";
  if (!r.ok) {
    state.view = { kind: "action-error", action: "download", text: mapUpdaterError(r.error) };
    render();
    return;
  }
  state.downloaded = r.data; // {ok, version, sizeBytes}
  state.view = { kind: "downloaded", info: r.data };
  render();
}

async function onInstall() {
  if (state.phase !== "idle") return;
  if (!state.downloaded) {
    state.view = { kind: "action-error", action: "install", text: "Нет скачанного обновления: сначала «Скачать»." };
    render();
    return;
  }
  const ver = (state.downloaded && state.downloaded.version) || (state.check && state.check.version) || "";
  const confirmed = window.confirm(
    "Установить обновление" + (ver ? " v" + ver : "") + "?\n\n" +
    "Приложение закроется и перезапустится после завершения инсталлятора (Windows: пассивный режим, без вопросов)."
  );
  if (!confirmed) return; // отказ пользователя — честный no-op
  state.phase = "installing";
  state.view = { kind: "installing" };
  render();
  const r = await invoke("update_install");
  state.phase = "idle";
  if (!r.ok) {
    state.view = { kind: "action-error", action: "install", text: mapUpdaterError(r.error) };
    render();
    return;
  }
  // На Windows приложение завершится само — этот текст увидит только Linux
  // (или если install() вернул управление): честно показываем message бэкенда.
  state.view = { kind: "installing", message: (r.data && r.data.message) || "" };
  render();
}

// ---------------------------------------------------------------------------
// События: updater://progress и updater://startup-check
// ---------------------------------------------------------------------------

function onProgress(ev) {
  const p = (ev && ev.payload) || {};
  // Обновляем карточку, только пока реально идёт скачивание/установка —
  // иначе устаревшее событие затёрло бы итоговое состояние.
  if (state.phase !== "downloading" && state.phase !== "installing") return;
  state.view = { kind: "downloading", ev: p };
  render();
}

function onStartupCheck(ev) {
  const res = (ev && ev.payload) || null;
  if (!res) return;
  state.check = res;
  if (shouldShowUpdateBanner(res)) showBanner(res);
  // Если карточка ещё в начальном состоянии (пользователь не кликал) —
  // показываем результат автопроверки в ней, а не только в баннере.
  const k = state.view && state.view.kind;
  if (k === "idle" || k === "not-configured" || k === "loading") {
    const cls = classifyCheckResult(res);
    if (cls.kind === "available") state.view = { kind: "available", res };
    else if (cls.kind === "up-to-date") state.view = { kind: "up-to-date", text: cls.text };
    else if (cls.kind === "not-configured") state.view = { kind: "not-configured", text: cls.text };
    else state.view = { kind: "check-error", text: cls.text };
    render();
  }
}

function showBanner(res) {
  if (state.bannerShown) return; // один баннер на сессию панели
  const header = document.querySelector("header");
  if (!header || !card) return;
  state.bannerShown = true;
  const el = document.createElement("div");
  el.className = "up-banner";
  el.id = "up-banner";
  el.innerHTML =
    '<span class="up-banner-text">Доступно обновление v' + esc(res.version || "") +
    (res.currentVersion ? " (сейчас v" + esc(res.currentVersion) + ")" : "") + "</span>" +
    '<span class="up-banner-spacer"></span>' +
    '<button class="up-btn up-btn-primary" id="up-banner-view">Посмотреть</button>' +
    '<button class="up-banner-close" id="up-banner-close" title="Скрыть баннер">×</button>';
  header.appendChild(el);
  el.querySelector("#up-banner-view").onclick = () => {
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.add("up-flash");
    setTimeout(() => card.classList.remove("up-flash"), 1600);
  };
  el.querySelector("#up-banner-close").onclick = () => el.remove();
}

// ---------------------------------------------------------------------------
// Инициализация
// ---------------------------------------------------------------------------

function init() {
  card = $("card-updater");
  if (!card) {
    // Карточки нет (например, панель вне Rui Desktop) — молча выходим,
    // честное сообщение о мосте уже показывает inline-скрипт hands.html.
    return;
  }
  body = $("updater-body");
  if (!body) {
    console.warn("[updater] нет #updater-body — карточка обновлений не отображается");
    return;
  }
  window.__RUI_UPDATER_LOADED__ = true;

  if (!hasBridge) {
    state.view = {
      kind: "error",
      text: "Мост __TAURI__ недоступен: панель работает внутри Rui Desktop (Tray → «Руки»). В обычном браузере апдейтер недоступен.",
    };
    render();
    return;
  }

  if (hasEvents) {
    try {
      window.__TAURI__.event.listen("updater://progress", onProgress);
      window.__TAURI__.event.listen("updater://startup-check", onStartupCheck);
    } catch (e) {
      state.eventsError = "событийный мост недоступен (" + String((e && e.message) || e) + ")";
    }
  } else {
    state.eventsError = "событийный мост __TAURI__.event недоступен";
  }

  loadStatus();
}

// Модульный <script> выполняется после разбора DOM — DOM уже готов.
init();

window.__RUI_UPDATER__ = {
  refresh: () => loadStatus(),
  check: () => onCheck(),
  state,
};