// side-update.js — тонкая браузерная обёртка сайд-кнопки обновлений P4 (Rui Desktop).
//
// Подключается из ui/index.html и ui/hands.html как <script type="module">.
// Вся проверяемая логика (решение о показе, фазы прогресса, интервалы/дебаунс,
// тексты поповера) — в ./side-update-logic.mjs и покрыта юнит-тестами
// (test/side-update-logic.mjs). Здесь — только то, что требует браузера: мост к
// Rust-командам, события, DOM сайд-кнопки и поповера, таймеры.
//
// Мост — тот же паттерн, что в updater.js/hands.html: window.__TAURI__.core.invoke
// через обёртку invoke() → {ok, data} | {ok:false, error}; события —
// window.__TAURI__.event.listen. DOM создаётся динамически, поэтому интеграция в
// страницу аддитивна: достаточно <link> на side-update.css и <script> сюда.
//
// Автообнаружение «без телодвижений» (требование Екатерины):
//   1) событие updater://startup-check (~5 с после старта приложения);
//   2) периодическая update_check() раз в CHECK_INTERVAL_MS (30 мин);
//   3) проверка при возврате фокуса окна (visibilitychange, с дебаунсом);
//   4) первичная проверка сразу после загрузки статуса (ловит случай, когда
//      startup-check уже прошёл — например, панель «Руки» открыли позже старта).
//
// Честные состояния: апдейтер не настроен (configured=false / pubkey отсутствует)
// → кнопка НЕ показывается (мусора не рисуем); ошибка фида → нейтрально, без
// мигания; нет моста __TAURI__ (обычный браузер) → кнопка не создаётся вовсе.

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
} from "./side-update-logic.mjs";

import { mapUpdaterError } from "./updater-logic.mjs";

// ---------------------------------------------------------------------------
// Мост к Rust (паттерн hands.html / updater.js)
// ---------------------------------------------------------------------------

const hasBridge = !!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
const hasEvents = !!(window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.event.listen);

async function invoke(name, args) {
  if (!hasBridge) return { ok: false, error: "Мост __TAURI__ недоступен" };
  try {
    const data = await window.__TAURI__.core.invoke(name, args || {});
    return { ok: true, data };
  } catch (e) {
    // update_download/update_install возвращают Err(String) — ошибка приходит строкой.
    return { ok: false, error: String((e && e.message) || e) };
  }
}

const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------------------------------------------------------------------------
// Состояние сайд-кнопки
// ---------------------------------------------------------------------------

const state = {
  status: null, // update_check_status()
  check: null, // последний update_check()/startup-check
  phase: "idle", // idle | checking | downloading | installing
  downloaded: null, // {version, sizeBytes}
  progress: null, // последнее событие updater://progress
  lastCheckAt: null, // timestamp последней попытки проверки
  busy: false, // идёт проверка/скачивание/установка (дебаунс)
  buttonState: "hidden",
  prevButtonState: "hidden",
  popoverOpen: false,
  eventsError: null,
  fadeTimer: null,
  periodicTimer: null,
  destroyed: false,
};

let root = null; // контейнер #su-side
let btn = null; // кнопка #su-btn
let pop = null; // поповер #su-pop

// ---------------------------------------------------------------------------
// DOM: создание сайд-кнопки и поповера
// ---------------------------------------------------------------------------

function buildDom() {
  if (root || !document.body) return;

  root = document.createElement("div");
  root.id = "su-side";
  root.className = "su-side su-hidden";

  btn = document.createElement("button");
  btn.id = "su-btn";
  btn.className = "su-btn";
  btn.type = "button";
  btn.setAttribute("aria-label", "Обновления");
  btn.innerHTML =
    '<span class="su-ring" aria-hidden="true"><span class="su-ring-hole"></span></span>' +
    '<span class="su-icon" aria-hidden="true">⟳</span>' +
    '<span class="su-label">Обновление</span>' +
    '<span class="su-badge su-hidden"></span>';
  btn.addEventListener("click", onBtnClick);

  pop = document.createElement("div");
  pop.id = "su-pop";
  pop.className = "su-pop su-hidden";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Действия обновления");

  root.appendChild(btn);
  root.appendChild(pop);
  document.body.appendChild(root);

  // Клик вне поповера / Escape — закрыть (крайний случай «повторный клик», AGENTS.md п.11).
  document.addEventListener("click", onDocClick, true);
  document.addEventListener("keydown", onKeydown, true);
}

function onDocClick(e) {
  if (!state.popoverOpen) return;
  if (pop && pop.contains(e.target)) return;
  if (btn && btn.contains(e.target)) return;
  closePopover();
}

function onKeydown(e) {
  if (e.key === "Escape" && state.popoverOpen) {
    closePopover();
    if (btn) btn.focus();
  }
}

// ---------------------------------------------------------------------------
// Рендер кнопки и поповера
// ---------------------------------------------------------------------------

function currentDecision() {
  return decideSideButtonState({
    status: state.status,
    check: state.check,
    phase: state.phase,
    downloaded: state.downloaded,
  });
}

function render() {
  if (!root || state.destroyed) return;
  const dec = currentDecision();
  const next = dec.state;
  const prev = state.buttonState;

  // Переход в «скрыто» из видимого — гасим с задержкой FADE_MS (кнопка ещё
  // мигает нейтрально, потом исчезает). Без резкого исчезновения.
  if (shouldFadeOut(prev, next)) {
    scheduleFade();
    return;
  }
  cancelFade();

  state.prevButtonState = prev;
  state.buttonState = next;

  // neutral показываем только если кнопка уже была видна (ошибка фида не роняет
  // кнопку на экран из ниоткуда).
  const visible =
    isSideButtonVisibleState(next) || (next === "neutral" && (prev === "available" || prev === "downloading" || prev === "ready" || prev === "neutral"));

  root.classList.toggle("su-hidden", !visible);
  btn.className = "su-btn" + (next === "available" ? " su-pulse" : "") + (next === "downloading" ? " su-busy" : "") + (next === "ready" ? " su-ready" : "") + (next === "neutral" ? " su-neutral" : "");
  btn.setAttribute("aria-label", sideButtonAria(next, dec.version, state.progress ? progressButtonState(state.progress).percent : null));

  // Бейдж с номером версии — только когда есть обновление/готово.
  const badge = btn.querySelector(".su-badge");
  const showBadge = (next === "available" || next === "ready") && dec.version;
  badge.classList.toggle("su-hidden", !showBadge);
  if (showBadge) badge.textContent = "v" + dec.version;

  // Прогресс-кольцо: процент (conic-gradient по --su-pct на .su-ring) или
  // индикатор-вращение, если общий размер неизвестен.
  const ring = btn.querySelector(".su-ring");
  if (next === "downloading") {
    const pb = progressButtonState(state.progress);
    if (pb.indeterminate) {
      ring.classList.add("su-ring-indet");
      ring.style.setProperty("--su-pct", "0");
    } else {
      ring.classList.remove("su-ring-indet");
      ring.style.setProperty("--su-pct", String(pb.percent));
    }
  } else {
    ring.classList.remove("su-ring-indet");
    ring.style.setProperty("--su-pct", "0");
  }

  if (state.popoverOpen) renderPopover();
}

function scheduleFade() {
  if (state.fadeTimer) return;
  // Держим кнопку нейтральной ещё FADE_MS, затем скрываем.
  btn.classList.remove("su-pulse", "su-busy", "su-ready");
  btn.classList.add("su-neutral");
  state.buttonState = "neutral";
  state.fadeTimer = setTimeout(() => {
    state.fadeTimer = null;
    if (state.destroyed) return;
    state.buttonState = "hidden";
    state.prevButtonState = "hidden";
    root.classList.add("su-hidden");
    closePopover();
  }, FADE_MS);
}

function cancelFade() {
  if (state.fadeTimer) {
    clearTimeout(state.fadeTimer);
    state.fadeTimer = null;
  }
}

function renderPopover() {
  if (!pop) return;
  const model = popoverModel({
    state: state.buttonState,
    check: state.check,
    downloaded: state.downloaded,
    status: state.status,
    progress: state.progress,
  });

  let html = '<div class="su-pop-head"><span class="su-pop-title">' + esc(model.title) + "</span>" +
    '<button class="su-pop-close" id="su-pop-close" type="button" aria-label="Закрыть">×</button></div>';
  if (model.subtitle) html += '<div class="su-pop-sub">' + esc(model.subtitle) + "</div>";
  if (model.error) html += '<div class="su-pop-err">' + esc(model.error) + "</div>";
  if (model.notes) html += '<div class="su-pop-notes">' + esc(model.notes) + "</div>";
  if (model.note) html += '<div class="su-pop-note">' + esc(model.note) + "</div>";
  if (state.eventsError) html += '<div class="su-pop-note">Прогресс может не обновляться: ' + esc(state.eventsError) + ". Кнопки работают.</div>";
  if (model.actions && model.actions.length) {
    html += '<div class="su-pop-actions">';
    for (const a of model.actions) {
      html += '<button class="su-pop-btn' + (a.primary ? " su-pop-btn-primary" : "") + '" data-su-action="' + esc(a.id) + '"' +
        (a.disabled ? " disabled" : "") + (a.title ? ' title="' + esc(a.title) + '"' : "") + " type=\"button\">" + esc(a.label) + "</button>";
    }
    html += "</div>";
  }
  pop.innerHTML = html;

  const closeBtn = pop.querySelector("#su-pop-close");
  if (closeBtn) closeBtn.onclick = () => closePopover();
  pop.querySelectorAll("[data-su-action]").forEach((b) => {
    b.onclick = () => {
      const act = b.getAttribute("data-su-action");
      if (act === "download") onDownload();
      else if (act === "install") onInstall();
      else if (act === "check") onCheck();
    };
  });
}

function openPopover() {
  if (!pop) return;
  state.popoverOpen = true;
  renderPopover();
  pop.classList.remove("su-hidden");
}

function closePopover() {
  if (!pop) return;
  state.popoverOpen = false;
  pop.classList.add("su-hidden");
}

function onBtnClick() {
  if (state.popoverOpen) closePopover();
  else openPopover();
}

// ---------------------------------------------------------------------------
// Действия (те же invoke-команды, что в карточке updater.js; логика состояний —
// в side-update-logic.mjs, маппинг ошибок — mapUpdaterError из updater-logic.mjs)
// ---------------------------------------------------------------------------

async function runCheck() {
  if (state.busy) return; // дебаунс: повторный клик во время запроса — no-op
  state.busy = true;
  state.phase = "checking";
  state.lastCheckAt = Date.now();
  render();
  const r = await invoke("update_check");
  state.busy = false;
  state.phase = "idle";
  if (!r.ok) {
    state.check = { ok: false, error: r.error, pubkeyConfigured: state.status ? state.status.pubkeyPresent !== false : undefined };
    render();
    return;
  }
  state.check = r.data;
  render();
}

async function onCheck() {
  await runCheck();
}

async function onDownload() {
  if (state.busy) return;
  if (!state.check || !state.check.available) {
    // Честно: сначала проверка (паттерн updater.js).
    await runCheck();
    if (!state.check || !state.check.available) return;
  }
  state.busy = true;
  state.phase = "downloading";
  state.progress = null;
  render();
  const r = await invoke("update_download");
  state.busy = false;
  state.phase = "idle";
  if (!r.ok) {
    state.check = state.check ? { ...state.check, ok: false, error: r.error } : { ok: false, error: r.error };
    render();
    return;
  }
  state.downloaded = r.data; // {ok, version, sizeBytes}
  render();
}

async function onInstall() {
  if (state.busy) return;
  if (!state.downloaded) return;
  const ver = (state.downloaded && state.downloaded.version) || (state.check && state.check.version) || "";
  const confirmed = window.confirm(
    "Установить обновление" + (ver ? " v" + ver : "") + "?\n\n" +
    "Приложение закроется и перезапустится после завершения инсталлятора (Windows: пассивный режим, без вопросов)."
  );
  if (!confirmed) return;
  state.busy = true;
  state.phase = "installing";
  render();
  const r = await invoke("update_install");
  state.busy = false;
  state.phase = "idle";
  if (!r.ok) {
    state.check = state.check ? { ...state.check, ok: false, error: r.error } : { ok: false, error: r.error };
    render();
    return;
  }
  // На Windows приложение завершится само; message увидит только Linux.
  render();
}

// ---------------------------------------------------------------------------
// События: updater://progress и updater://startup-check
// ---------------------------------------------------------------------------

function onProgress(ev) {
  const p = (ev && ev.payload) || {};
  state.progress = p;
  const phase = String(p.phase || "");
  if (phase === "started" || phase === "progress") state.phase = "downloading";
  else if (phase === "downloaded" || phase === "cached") state.phase = "idle";
  else if (phase === "installing") state.phase = "installing";
  render();
}

function onStartupCheck(ev) {
  const res = (ev && ev.payload) || null;
  if (!res) return;
  state.check = res;
  state.lastCheckAt = Date.now();
  render();
}

// ---------------------------------------------------------------------------
// Автообнаружение: периодическая проверка + visibilitychange
// ---------------------------------------------------------------------------

function startPeriodic() {
  if (state.periodicTimer) return;
  state.periodicTimer = setInterval(() => {
    if (state.destroyed) return;
    if (shouldRunPeriodicCheck({ lastCheckAt: state.lastCheckAt, now: Date.now(), busy: state.busy })) {
      runCheck();
    }
  }, CHECK_INTERVAL_MS);
}

function onFocusReturn() {
  if (document.visibilityState !== "visible") return;
  if (shouldCheckOnFocus({ lastCheckAt: state.lastCheckAt, now: Date.now(), busy: state.busy })) {
    runCheck();
  }
}

// ---------------------------------------------------------------------------
// Инициализация
// ---------------------------------------------------------------------------

async function loadStatus() {
  const r = await invoke("update_check_status");
  if (!r.ok) {
    // Статус не получить — кнопка не нужна (честная деградация, без мусора).
    state.status = null;
    render();
    return;
  }
  state.status = r.data;
  render();
  // Первичная проверка: ловим случай, когда startup-check уже прошёл (панель
  // открыли позже старта). Если апдейтер не настроен — не дёргаем фид.
  if (r.data && r.data.configured && r.data.pubkeyPresent !== false) {
    await runCheck();
  }
}

function init() {
  if (!hasBridge) {
    // Обычный браузер (вне Rui Desktop): моста нет — кнопку не создаём вовсе,
    // чтобы не показывать мёртвый элемент. Честное сообщение уже даёт страница.
    window.__RUI_SIDE_UPDATE_LOADED__ = true;
    return;
  }
  buildDom();
  window.__RUI_SIDE_UPDATE_LOADED__ = true;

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

  document.addEventListener("visibilitychange", onFocusReturn);
  startPeriodic();
  loadStatus();
}

init();

window.__RUI_SIDE_UPDATE__ = {
  state,
  refresh: () => loadStatus(),
  check: () => runCheck(),
  render,
};