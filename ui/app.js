/* Личный ИИ-хаб — веб-клиент. Vanilla JS, без сборки и без CDN-зависимостей.
 *
 * Механика: токен в localStorage; треды/сообщения — из API (сервер — источник истины);
 * стрим — fetch + SSE-парсер (EventSource не умеет заголовки); markdown рендерится
 * через markdown-it + DOMPurify (анти-XSS) + highlight.js; офлайн-сообщения копятся
 * в localStorage-outbox и уходят при восстановлении сети (offline-толерантность, §1 спеки).
 *
 * P1: ручки сэмплинга per-thread (A1), reasoning-блок и честные метрики (A2),
 * честная подсказка первой регистрации (A4), редактор ассистентов (B1).
 * P1.5 A3v1: раздел «Харнесс» — конфиг rui-harness (GET/PUT /hub/harness/config)
 * и журнал сессий (GET /hub/harness/journal), пустые состояния и честные ошибки.
 * P2 G3: голосовой UI — mic-button (запись MediaRecorder → STT → текст в поле ввода,
 * без авто-отправки) и tts-button у сообщений ассистента (TTS → Audio element).
 * P2 G4: персона «Джарвис» — пресет персоны (assistants.voice) + persona-selector в шапке.
 */
const API = "/hub";
// P4: версия веб-UI — повышай при выкладке веб-изменений; плашка обновлений показывает
// релиз хаба только если он новее этой версии (сравнение по semver, см. ниже).
const WEB_VERSION = "0.1.0";
const $ = (sel) => document.querySelector(sel);

const state = {
  token: localStorage.getItem("aihub_token") || null,
  user: null,
  threads: [],
  current: null,
  streaming: false,
  outbox: JSON.parse(localStorage.getItem("aihub_outbox") || "[]"),
  assistants: [],
  currentAssistant: "default",
  abortCtrl: null,
};

/* Rui Desktop (Этап 4): толерантность к отсутствующим vendor-скриптам — если markdown-it
 * не загрузился, renderMarkdown уходит в текст-режим, приложение не падает. */
const md = window.markdownit ? window.markdownit({ html: false, linkify: true, breaks: true }) : null;

/* ---------- DSH UI: тема, сайдбар, навигация настроек ----------
 * Контракт (styles.css / index.html — отдельный субагент; имена жёсткие):
 * - Тема: #btn-theme (сайдбар) + #theme-select (настройки, auto|light|dark); тёмная тема =
 *   атрибут data-ds-dark-theme на document.body; выбор в localStorage (aihub_theme).
 *   #btn-theme — цикл auto → light → dark → auto; текущий режим в title кнопки.
 * - Сайдбар: aside#sidebar; #btn-sidebar-collapse — 280px ↔ 56px на десктопе
 *   (класс .sidebar-collapsed на aside, состояние в localStorage aihub_sidebar);
 *   #sidebar-backdrop — мобилка <=768px: шторка + клик по backdrop закрывает
 *   (видимость управляет класс .hidden).
 * - Настройки: #settings-nav (.sp-nav-btn[data-section]) переключает .sp-section[data-section]
 *   (активная секция видна, остальные hidden). Толерантно: нет #settings-nav или .sp-section —
 *   навигация деградирует молча, DOM настроек НЕ трогаем (#sp-*, #telemetry-toggle на месте). */
const THEME_KEY = "aihub_theme";
const SIDEBAR_KEY = "aihub_sidebar";
const THEME_MODES = ["auto", "light", "dark"];
const THEME_LABEL = { auto: "Авто — как в системе", light: "Светлая", dark: "Тёмная" };
let themeMq = null;
let themeMqHandler = null;

function isMobileUI() { return window.innerWidth <= 768; }

function themeStored() {
  const v = localStorage.getItem(THEME_KEY);
  return THEME_MODES.indexOf(v) >= 0 ? v : "auto";
}

/* applyTheme(mode): auto — слушаем matchMedia('(prefers-color-scheme: dark)') и вешаем/снимаем
 * атрибут data-ds-dark-theme; light/dark — явно. Выбор сохраняем в localStorage (aihub_theme). */
function applyTheme(mode) {
  const m = THEME_MODES.indexOf(mode) >= 0 ? mode : "auto";
  try { localStorage.setItem(THEME_KEY, m); } catch (e) { /* приватный режим — тема не сохранится */ }
  if (themeMq && themeMqHandler) {
    if (themeMq.removeEventListener) themeMq.removeEventListener("change", themeMqHandler);
    else if (themeMq.removeListener) themeMq.removeListener(themeMqHandler);
    themeMqHandler = null;
  }
  const setDark = (on) => {
    if (on) document.body.setAttribute("data-ds-dark-theme", "");
    else document.body.removeAttribute("data-ds-dark-theme");
  };
  if (m === "auto") {
    if (window.matchMedia) {
      themeMq = window.matchMedia("(prefers-color-scheme: dark)");
      themeMqHandler = (ev) => setDark(ev.matches);
      if (themeMq.addEventListener) themeMq.addEventListener("change", themeMqHandler);
      else if (themeMq.addListener) themeMq.addListener(themeMqHandler); // старый Safari
      setDark(themeMq.matches);
    } else setDark(false); // нет matchMedia — светлая
  } else {
    setDark(m === "dark");
  }
  syncThemeUi(m);
}

function syncThemeUi(m) {
  const sel = $("#theme-select");
  if (sel && sel.value !== m) sel.value = m;
  const btn = $("#btn-theme");
  if (btn) {
    btn.title = "Тема: " + (THEME_LABEL[m] || m) + " — нажми, чтобы переключить (auto → light → dark)";
    btn.setAttribute("aria-label", btn.title);
  }
}

applyTheme(themeStored()); // при загрузке: из localStorage, default auto
const btnTheme = $("#btn-theme");
if (btnTheme) btnTheme.addEventListener("click", () => {
  const cur = themeStored();
  applyTheme(cur === "auto" ? "light" : cur === "light" ? "dark" : "auto"); // цикл auto → light → dark → auto
});
const selTheme = $("#theme-select");
if (selTheme) selTheme.addEventListener("change", () => applyTheme(selTheme.value));

/* Сайдбар: сворачивание на десктопе (280px ↔ 56px) + шторка/backdrop на мобилке. */
function setSidebarCollapsed(collapsed) {
  const sb = $("#sidebar");
  if (!sb) return;
  sb.classList.toggle("sidebar-collapsed", !!collapsed);
  try { localStorage.setItem(SIDEBAR_KEY, collapsed ? "collapsed" : "expanded"); } catch (e) { /* игнор */ }
  const btn = $("#btn-sidebar-collapse");
  if (btn) {
    btn.title = collapsed ? "Развернуть сайдбар" : "Свернуть сайдбар (280px ↔ 56px)";
    btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }
}

function setSidebarOpen(open) {
  const sb = $("#sidebar");
  if (!sb) return;
  sb.classList.toggle("open", !!open);
  const bd = $("#sidebar-backdrop");
  if (bd) bd.classList.toggle("hidden", !(open && isMobileUI())); // backdrop — только мобилка
}

setSidebarCollapsed(localStorage.getItem(SIDEBAR_KEY) === "collapsed"); // восстановить состояние при загрузке
setSidebarOpen(false); // стартовое состояние: шторка закрыта, backdrop скрыт
const btnCollapse = $("#btn-sidebar-collapse");
if (btnCollapse) btnCollapse.addEventListener("click", () => {
  const sb = $("#sidebar");
  setSidebarCollapsed(!(sb && sb.classList.contains("sidebar-collapsed")));
});
const btnMenu = $("#btn-menu");
if (btnMenu) btnMenu.addEventListener("click", () => {
  const sb = $("#sidebar");
  setSidebarOpen(!(sb && sb.classList.contains("open")));
});
const sidebarBackdrop = $("#sidebar-backdrop");
if (sidebarBackdrop) sidebarBackdrop.addEventListener("click", () => setSidebarOpen(false));
window.addEventListener("resize", () => {
  const bd = $("#sidebar-backdrop");
  if (bd && !isMobileUI()) bd.classList.add("hidden"); // десктоп — backdrop не нужен
});

/* Настройки: переключение секций через #settings-nav. Толерантно: нет навигации или
 * .sp-section — молчаливая деградация (только .active на кнопках), DOM настроек не трогаем. */
function initSettingsNav() {
  const nav = $("#settings-nav");
  if (!nav) return;
  const btns = Array.prototype.slice.call(nav.querySelectorAll(".sp-nav-btn[data-section]"));
  if (!btns.length) return;
  const sections = Array.prototype.slice.call(document.querySelectorAll(".sp-section[data-section]"));
  const activate = (name) => {
    for (const sec of sections) {
      const on = sec.getAttribute("data-section") === name;
      sec.classList.toggle("hidden", !on);
      sec.classList.toggle("active", on);
    }
    for (const b of btns) b.classList.toggle("active", b.getAttribute("data-section") === name);
  };
  for (const b of btns) b.addEventListener("click", () => activate(b.getAttribute("data-section")));
  const initial = nav.querySelector(".sp-nav-btn.active") || btns[0];
  activate(initial.getAttribute("data-section"));
}
initSettingsNav();

/* ---------- API ---------- */
async function api(path, opts = {}) {
  const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
  if (state.token) headers["Authorization"] = "Bearer " + state.token;
  const r = await fetch(API + path, Object.assign({}, opts, { headers }));
  if (r.status === 401) { showAuth("Сессия истекла — войди заново"); throw new Error("unauthorized"); }
  if (!r.ok) { const t = await r.text(); throw new Error(t || "HTTP " + r.status); }
  return r.json();
}

/* ---------- auth ---------- */
function showAuth(hint) {
  $("#auth").classList.remove("hidden");
  $("#app").classList.add("hidden");
  $("#auth-hint").textContent = hint || "Вход в хаб";
  refreshAuthHint();
}

/* P1 A4: форма единая (register-then-login), но подсказка честная: на пустом хабе
 * «первая регистрация», на занятом — «вход». GET /hub/auth/status — публичный. */
async function refreshAuthHint() {
  try {
    const s = await (await fetch(API + "/auth/status")).json();
    const hint = $("#auth-hint").textContent;
    if (hint === "Вход в хаб" || hint.startsWith("Первая регистрация")) {
      $("#auth-hint").textContent = s.registered
        ? "Вход в хаб"
        : "Первая регистрация — создай аккаунт (хаб ещё не занят)";
      $("#auth-submit").textContent = s.registered ? "Войти" : "Создать аккаунт и войти";
    }
  } catch (e) { /* хаб недоступен — дефолтная подсказка останется */ }
}

function showApp() {
  $("#auth").classList.add("hidden");
  $("#app").classList.remove("hidden");
}

async function boot() {
  // Rui Desktop (bootfix): устойчивый handshake. В Tauri-окне сразу showApp() и
  // connectLocalDaemon(): спокойный статус «Подключаю локальное ядро…», polling
  // detectDaemon() каждые 500 мс до 20 с + событие daemon://ready; при успехе —
  // initLocalDaemon(), при отказе — экран с реальной причиной и кнопкой «Повторить».
  if (window.__TAURI__ && window.__TAURI__.core) {
    showApp();
    const ok = await connectLocalDaemon();
    if (ok) initLocalDaemon(); // асинхронно: UI не блокируется до первого /api/status
    return; // при отказе connectLocalDaemon уже показал экран с причиной и «Повторить»
  }
  if (!state.token) { showAuth(); return; }
  try {
    state.threads = await api("/threads");
    await loadAssistants();
    state.user = { email: "" };
    $("#who").textContent = "онлайн";
    showApp();
    checkForUpdate(); // P4: тихо проверить новый релиз харнесса (GET /hub/harness/update)
    renderThreads();
    renderAssistants();
    loadSamplingPanel();
    refreshMemoryBadge(); // P2 M1: индикатор «🧠 N» в шапке чата
    loadVoicesBadgeCache(); // P2 G5: реестр голосов — для provenance-бейджей (тихо, без rescan)
    flushOutbox();
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    showAuth("Хаб недоступен: " + e.message);
  }
}

$("#auth-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const email = $("#auth-email").value.trim();
  const password = $("#auth-password").value;
  const btn = $("#auth-submit");
  btn.disabled = true;
  $("#auth-error").classList.add("hidden");
  try {
    // P0: один пользователь. Первая попытка — регистрация; если хаб уже занят — вход.
    let r;
    try {
      r = await fetch(API + "/auth/register", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, name: "" }),
      });
      if (r.status === 403) r = null; // уже зарегистрирован → вход
    } catch (e) { r = null; }
    if (!r || !r.ok) {
      r = await fetch(API + "/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
    }
    if (!r.ok) {
      const t = await r.text();
      throw new Error(t.includes("detail") ? JSON.parse(t).detail : "Неверная почта или пароль");
    }
    const data = await r.json();
    state.token = data.token;
    localStorage.setItem("aihub_token", data.token);
    await boot();
  } catch (e) {
    $("#auth-error").textContent = e.message;
    $("#auth-error").classList.remove("hidden");
  } finally {
    btn.disabled = false;
  }
});

$("#btn-logout").addEventListener("click", () => {
  localStorage.removeItem("aihub_token");
  state.token = null; state.current = null;
  showAuth();
});

/* ---------- треды ---------- */
function renderThreads() {
  const ul = $("#threads");
  ul.innerHTML = "";
  for (const t of state.threads) {
    const li = document.createElement("li");
    if (t.id === state.current) li.classList.add("active");
    const pin = t.pinned ? '<span class="pin">📌</span>' : "";
    li.innerHTML = pin + "<span>" + escapeHtml(t.title || "Без названия") + "</span>";
    li.addEventListener("click", () => openThread(t.id));
    ul.appendChild(li);
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function loadThreads(q) {
  state.threads = await api("/threads" + (q ? "?q=" + encodeURIComponent(q) : ""));
  renderThreads();
}

let searchTimer = null;
$("#search").addEventListener("input", (ev) => {
  clearTimeout(searchTimer);
  const q = ev.target.value.trim();
  searchTimer = setTimeout(() => loadThreads(q).catch((e) => setStatus("Поиск: " + e.message)), 300);
});

$("#btn-new").addEventListener("click", async () => {
  // Rui Desktop (Этап 4): в local-mode «Новый чат» — новая локальная сессия демона
  if (LOCAL.active) { daemonNewSession(); return; }
  try {
    const t = await api("/threads", { method: "POST", body: JSON.stringify({ title: "Новый чат", assistant_id: state.currentAssistant }) });
    state.threads.unshift(t);
    renderThreads();
    await openThread(t.id);
  } catch (e) { setStatus("Не удалось создать чат: " + e.message); }
});

async function openThread(id) {
  state.current = id;
  const t = state.threads.find((x) => x.id === id);
  state.currentAssistant = (t && t.assistant_id) || "default";
  $("#chat-title").textContent = t ? (t.title || "Без названия") : "Чат";
  loadSamplingPanel();
  renderAssistants();
  $("#persona-selector").classList.remove("hidden"); // P2 G4: персона треда видна в шапке
  $("#btn-export-md").classList.remove("hidden");
  $("#btn-export-json").classList.remove("hidden");
  $("#btn-del-thread").classList.remove("hidden");
  renderThreads();
  loadThreadSummary(); // P2 V3: индикатор сжатия (нет саммари — индикатора нет)
  const box = $("#messages");
  box.innerHTML = '<div class="empty">Загрузка…</div>';
  try {
    const msgs = await api("/threads/" + id + "/messages");
    renderMessages(msgs);
  } catch (e) { box.innerHTML = ""; setStatus("Ошибка загрузки: " + e.message); }
  if (isMobileUI()) setSidebarOpen(false); // DSH UI: на мобилке закрыть шторку + скрыть backdrop
}

$("#btn-del-thread").addEventListener("click", async () => {
  if (!state.current || !confirm("Удалить чат вместе с историей?")) return;
  try {
    await api("/threads/" + state.current, { method: "DELETE" });
    state.threads = state.threads.filter((t) => t.id !== state.current);
    state.current = null;
    $("#messages").innerHTML = '<div class="empty">Выбери или создай чат</div>';
    $("#summary-banner").classList.add("hidden"); // P2 V3: тред удалён — индикатора нет
    renderThreads();
  } catch (e) { setStatus("Не удалось удалить: " + e.message); }
});

/* ---------- DSH UI: контракт сообщений — .reasoning, .tool-details, .code-block ----------
 * Размышление и tool-вызовы — раскрывающиеся блоки: свёрнуты по умолчанию, клик по head
 * раскрывает с плавной анимацией (max-height/opacity, 0.2s cubic-bezier(0.4,0,0.2,1) —
 * transition в styles.css; здесь задаются целевые значения). Блоки кода оборачиваются
 * в .code-block с .code-head (span.code-lang + button.code-copy «Копировать»). */
function wireDisclosure(box, head, body) {
  body.style.overflow = "hidden";
  body.style.maxHeight = "0px"; // свёрнуто по умолчанию
  body.style.opacity = "0";
  box.setAttribute("aria-expanded", "false");
  head.setAttribute("role", "button");
  head.tabIndex = 0;
  const toggle = () => {
    const open = !box.classList.contains("open");
    box.classList.toggle("open", open);
    box.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      body.style.maxHeight = body.scrollHeight + "px";
      body.style.opacity = "1";
    } else {
      body.style.maxHeight = "0px";
      body.style.opacity = "0";
    }
  };
  head.addEventListener("click", toggle);
  head.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); }
  });
}

function makeReasoningBlock(headText, bodyText) {
  const box = document.createElement("div");
  box.className = "reasoning";
  const head = document.createElement("div");
  head.className = "reasoning-head";
  head.textContent = headText || "💭 Размышление";
  const body = document.createElement("div");
  body.className = "reasoning-body";
  body.textContent = bodyText || "";
  box.appendChild(head);
  box.appendChild(body);
  wireDisclosure(box, head, body);
  return box;
}

/* Tool-вызов → .tool-details > .tool-head (статус-иконка ✓/✗ + имя) + .tool-body (аргументы,
 * результат). Извлечение полей толерантное: name/tool/function.name; arguments/args;
 * result/output/response. Статус: ok===false / error / status==="error" → ✗. */
function makeToolDetails(tc) {
  const name = tc.name || tc.tool || (tc.function && tc.function.name) || "tool";
  const failed = tc.ok === false || tc.error != null || tc.status === "error";
  const box = document.createElement("div");
  box.className = "tool-details";
  const head = document.createElement("div");
  head.className = "tool-head";
  const icon = document.createElement("span");
  icon.className = "tool-status " + (failed ? "tool-status-err" : "tool-status-ok");
  icon.textContent = failed ? "✗" : "✓";
  icon.title = failed ? "ошибка вызова инструмента" : "инструмент выполнен";
  const title = document.createElement("span");
  title.className = "tool-name";
  title.textContent = String(name);
  head.appendChild(icon);
  head.appendChild(title);
  const body = document.createElement("div");
  body.className = "tool-body";
  const fmt = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
  const args = tc.arguments != null ? tc.arguments : (tc.args != null ? tc.args : (tc.function && tc.function.arguments));
  if (args != null && args !== "") {
    const a = document.createElement("div");
    a.className = "tool-args";
    a.textContent = fmt(args);
    body.appendChild(a);
  }
  const res = tc.result != null ? tc.result : (tc.output != null ? tc.output : tc.response);
  if (res != null && res !== "") {
    const r = document.createElement("div");
    r.className = "tool-result";
    r.textContent = fmt(res);
    body.appendChild(r);
  }
  if (!body.childNodes.length) body.textContent = "—";
  box.appendChild(head);
  box.appendChild(body);
  wireDisclosure(box, head, body);
  return box;
}

/* Толерантное извлечение reasoning: строка или объект {text|content}. */
function reasoningOf(m) {
  const r = m.reasoning;
  if (!r) return "";
  if (typeof r === "string") return r.trim();
  if (typeof r === "object") {
    const t = r.text != null ? r.text : (r.content != null ? r.content : "");
    return String(t).trim();
  }
  return "";
}

function toolCallsOf(m) {
  const raw = m.tool_calls || m.toolCalls || m.tools;
  return Array.isArray(raw) ? raw.filter(Boolean) : [];
}

/* Блоки кода → .code-block с .code-head (язык + «Копировать»). Идемпотентно: уже обёрнутые
 * блоки пропускаем. Язык — из класса code (language-xxx / lang-xxx); нет — «код». */
function wrapCodeBlocks(el) {
  el.querySelectorAll("pre").forEach((pre) => {
    if (pre.parentElement && pre.parentElement.classList.contains("code-block")) return;
    const code = pre.querySelector("code") || pre;
    const mLang = String(code.className || "").match(/(?:language|lang)-([\w+#.-]+)/);
    const wrap = document.createElement("div");
    wrap.className = "code-block";
    const head = document.createElement("div");
    head.className = "code-head";
    const langSpan = document.createElement("span");
    langSpan.className = "code-lang";
    langSpan.textContent = mLang ? mLang[1] : "код";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "code-copy";
    copyBtn.textContent = "Копировать";
    copyBtn.title = "Скопировать код в буфер обмена";
    copyBtn.addEventListener("click", () => copyCodeBtn(copyBtn, String(code.textContent || "")));
    head.appendChild(langSpan);
    head.appendChild(copyBtn);
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(head);
    wrap.appendChild(pre);
  });
}

/* «Копировать» → «Скопировано» на 1.5 с → обратно. clipboard API + fallback textarea/execCommand
 * (http — не secure context: navigator.clipboard недоступен). */
function copyCodeBtn(btn, text) {
  const done = (ok) => {
    btn.textContent = ok ? "Скопировано" : "Не скопировалось";
    setTimeout(() => { btn.textContent = "Копировать"; }, 1500);
  };
  const fallback = () => {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      done(!!ok);
    } catch (e) { done(false); }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => done(true), fallback);
  } else fallback();
}

/* ---------- рендер сообщений ---------- */
function renderMarkdown(el, text) {
  // Rui Desktop (Этап 4): деградация без markdown-it/DOMPurify/hljs — текст как есть,
  // блоки кода всё равно оборачиваются в .code-block (кнопка «Копировать» работает).
  if (!md || !window.DOMPurify) {
    el.textContent = String(text == null ? "" : text);
    wrapCodeBlocks(el);
    return;
  }
  el.innerHTML = DOMPurify.sanitize(md.render(text));
  if (window.hljs) el.querySelectorAll("pre code").forEach((b) => window.hljs.highlightElement(b));
  wrapCodeBlocks(el); // DSH UI: .code-block + «Копировать»
}

function messageEl(m) {
  const div = document.createElement("div");
  div.className = "msg " + (m.role === "user" ? "msg-user" : "msg-assistant");
  if (m.role === "user") {
    // DSH UI контракт: текст пользователя в .bubble-user
    const bubble = document.createElement("div");
    bubble.className = "bubble-user";
    bubble.textContent = m.content;
    div.appendChild(bubble);
  } else {
    // DSH UI контракт: reasoning (если в сообщении есть поле reasoning) и tool-вызовы —
    // раскрывающиеся блоки (.reasoning / .tool-details) над ответом, свёрнуты по умолчанию.
    const rt = reasoningOf(m);
    if (rt) div.appendChild(makeReasoningBlock("💭 Размышление", rt));
    for (const tc of toolCallsOf(m)) div.appendChild(makeToolDetails(tc));
    const body = document.createElement("div");
    body.className = "body";
    renderMarkdown(body, m.content);
    div.appendChild(body);
  }
  const meta = document.createElement("div");
  meta.className = "meta";
  meta.textContent = (m.model ? m.model + " · " : "") + (m.tokens ? m.tokens + " токенов" : "");
  if (m.role === "assistant" && !state.streaming) {
    const btn = document.createElement("button");
    btn.className = "regen-btn";
    btn.textContent = "↻ перегенерировать";
    btn.addEventListener("click", () => regenerate(m));
    meta.appendChild(btn);
    // P2 G3: tts-button — «▶︎ озвучить» сообщение синтезированным голосом (POST /hub/voice/tts).
    // Во время синтеза кнопка disabled («…синтезирую»), во время воспроизведения — «⏹ стоп».
    const ttsBtn = document.createElement("button");
    ttsBtn.type = "button";
    ttsBtn.className = "tts-button";
    ttsBtn.textContent = "▶︎ озвучить";
    ttsBtn.title = "Озвучить сообщение синтезированным голосом (голос персоны, если задан)";
    ttsBtn.addEventListener("click", () => {
      if (voice.playBtn === ttsBtn) { stopPlayback(); setStatus(""); return; } // стоп во время воспроизведения
      speakMessage(ttsBtn, m.content);
    });
    meta.appendChild(ttsBtn);
    // P2 G5: provenance-бейдж — «синтезировано» для голосов-плагинов и синтетических персон
    // (Джарвис); встроенные CC0/CC BY голоса — license-бейдж. Честно: все голоса хаба
    // синтезируются локально (Piper); реестр голосов подгружается при входе (vcVoices).
    const vcBadge = voiceProvenanceBadge();
    if (vcBadge) meta.appendChild(vcBadge);
  }
  div.appendChild(meta);
  return div;
}

/* P2 G5: бейдж происхождения голоса текущей персоны треда (для tts-button).
 * «синтезировано» — плагин или синтетическая персона; license-бейдж (CC0 / CC BY 4.0) —
 * встроенный голос. Реестр ещё не загружен / голос неизвестен — бейджа нет (честно). */
function voiceProvenanceBadge() {
  const a = state.assistants.find((x) => x.id === state.currentAssistant);
  const vid = (a && a.voice) || "ru_RU-denis-medium";
  if (a && a.id === "jarvis") {
    const b = document.createElement("span");
    b.className = "vc-badge vc-badge-synth";
    b.textContent = "синтезировано";
    b.title = "Персона «Джарвис» — синтетическая ИИ-персона (голос ru_RU-denis-medium, CC0)";
    return b;
  }
  const entry = vcVoices ? vcVoices[vid] : null;
  if (entry && entry.source === "plugin") {
    const b = document.createElement("span");
    b.className = "vc-badge vc-badge-synth";
    b.textContent = "синтезировано";
    b.title = "Голос-плагин: " + (entry.provenance || vid) + " · license: " + (entry.license || "—");
    return b;
  }
  if (entry && entry.license) {
    const b = document.createElement("span");
    b.className = "vc-badge";
    b.textContent = entry.license;
    b.title = "Встроенный голос: " + vid + " · " + (entry.provenance || "");
    return b;
  }
  return null;
}

function renderMessages(msgs) {
  stopPlayback(); // P2 G3: перерисовка ленты (открыть тред / новый ответ) — предыдущее воспроизведение стоп
  const box = $("#messages");
  box.innerHTML = "";
  if (!msgs.length) { box.innerHTML = '<div class="empty">Напиши первое сообщение — хаб на связи</div>'; return; }
  for (const m of msgs) box.appendChild(messageEl(m));
  box.scrollTop = box.scrollHeight;
}

function setStatus(text) { $("#status").textContent = text || ""; }

/* Этап 5: компактный тост (инфо/ошибка) — авто-скрытие через 4 с. Визуальный стиль
 * повторяет showErrorToast (fixed, низ по центру), но showErrorToast адресован
 * телеметрии сбоев (кнопка «Перезагрузить» + отчёт) — для информационных сообщений
 * не переиспользуется, чтобы не ломать его контракт. */
let uiToastTimer = null;
function uiToast(text, kind) {
  let el = document.getElementById("ui-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "ui-toast";
    document.body.appendChild(el);
  }
  el.textContent = String(text || "");
  el.className = "ui-toast show" + (kind === "err" ? " ui-toast-err" : kind === "ok" ? " ui-toast-ok" : "");
  if (uiToastTimer) clearTimeout(uiToastTimer);
  uiToastTimer = setTimeout(() => { el.classList.remove("show"); }, 4000);
}

/* ---------- P2 V3: компрессия треда — индикатор «тред сжат: саммари до сообщения N» ---------- */
/* Статичный баннер над лентой сообщений: не мешает стримингу (лента скроллится независимо).
 * Честное состояние: нет саммари — индикатора нет. Клик по <summary> раскрывает текст саммари. */
async function loadThreadSummary() {
  const banner = $("#summary-banner");
  banner.classList.add("hidden");
  banner.open = false;
  if (!state.current) return;
  try {
    const data = await api("/threads/" + state.current + "/summary");
    const s = data && data.summary;
    if (!s) return; // нет саммари — индикатора нет
    $("#summary-n").textContent = String(s.upto_version != null ? s.upto_version : s.upto_msg_id);
    $("#summary-body").textContent = s.summary || "";
    banner.classList.remove("hidden");
  } catch (e) { /* индикатор некритичен: не роняем чат (401 уже обработан в api()) */ }
}

/* ---------- P1 A1/B1: ручки сэмплинга, ассистенты, редактор персоны ---------- */
const SP_DEFAULTS = { temperature: 0.7, top_p: 0.8, frequency_penalty: 0, presence_penalty: 0, max_tokens: 4096, thinking: false };

function samplingKey() { return "aihub_sampling_" + (state.current || "default"); }

function loadSamplingPanel() {
  let s = SP_DEFAULTS;
  try { s = Object.assign({}, SP_DEFAULTS, JSON.parse(localStorage.getItem(samplingKey()) || "{}")); } catch (e) {}
  $("#sp-temp").value = s.temperature;
  $("#sp-topp").value = s.top_p;
  $("#sp-freq").value = s.frequency_penalty;
  $("#sp-pres").value = s.presence_penalty;
  $("#sp-maxtok").value = s.max_tokens;
  $("#sp-think").checked = !!s.thinking;
}

function samplingPayload() {
  const s = {
    temperature: parseFloat($("#sp-temp").value),
    top_p: parseFloat($("#sp-topp").value),
    frequency_penalty: parseFloat($("#sp-freq").value),
    presence_penalty: parseFloat($("#sp-pres").value),
    max_tokens: parseInt($("#sp-maxtok").value, 10),
    thinking: $("#sp-think").checked,
  };
  if (state.current) localStorage.setItem(samplingKey(), JSON.stringify(s));
  // NaN → null в JSON → сервер возьмёт дефолты ассистента (безопасно, A4-гигиена)
  return {
    temperature: s.temperature, top_p: s.top_p,
    frequency_penalty: s.frequency_penalty, presence_penalty: s.presence_penalty,
    max_tokens: s.max_tokens, enable_thinking: s.thinking,
  };
}

$("#btn-settings").addEventListener("click", () => {
  const p = $("#settings-panel");
  p.classList.toggle("hidden");
  if (!p.classList.contains("hidden")) { loadSamplingPanel(); syncTelemetryToggle(); }
});

async function loadAssistants() {
  try { state.assistants = await api("/assistants"); } catch (e) { state.assistants = []; }
}

/* P2 G4: подпись персоны — 💭 если thinking, 🔊 если задан голосовой профиль (озвучка TTS). */
function personaLabel(a) { return a.name + (a.thinking ? " 💭" : "") + (a.voice ? " 🔊" : ""); }

function renderAssistants() {
  const bar = $("#assistants-bar");
  bar.innerHTML = "";
  for (const a of state.assistants) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip" + (a.id === state.currentAssistant ? " active" : "");
    b.textContent = personaLabel(a);
    b.title = a.voice ? "Редактировать ассистента (голос: " + a.voice + ")" : "Редактировать ассистента";
    b.addEventListener("click", () => openAssistantModal(a));
    bar.appendChild(b);
  }
  const add = document.createElement("button");
  add.type = "button";
  add.className = "chip add";
  add.textContent = "+ Ассистент";
  add.addEventListener("click", () => openAssistantModal(null));
  bar.appendChild(add);
  const sel = $("#sp-assistant");
  sel.innerHTML = "";
  for (const a of state.assistants) {
    const o = document.createElement("option");
    o.value = a.id;
    o.textContent = personaLabel(a);
    sel.appendChild(o);
  }
  if (state.currentAssistant) sel.value = state.currentAssistant;
  // P2 G4: селектор персоны в шапке чата — тот же state.currentAssistant + привязка к треду.
  const psel = $("#persona-selector");
  psel.innerHTML = "";
  for (const a of state.assistants) {
    const o = document.createElement("option");
    o.value = a.id;
    o.textContent = personaLabel(a);
    psel.appendChild(o);
  }
  if (state.currentAssistant) psel.value = state.currentAssistant;
}

$("#sp-assistant").addEventListener("change", async () => {
  state.currentAssistant = $("#sp-assistant").value;
  if (state.current) {
    try {
      await api("/threads/" + state.current, { method: "PATCH", body: JSON.stringify({ assistant_id: state.currentAssistant }) });
      const t = state.threads.find((x) => x.id === state.current);
      if (t) t.assistant_id = state.currentAssistant;
    } catch (e) { setStatus("Привязка ассистента: " + e.message); }
  }
  renderAssistants();
});

/* P2 G4: селектор персоны в шапке чата — привязка треда к персоне (PATCH assistant_id);
 * дефолт (не трогать селектор) = текущее поведение: у треда остаётся его ассистент. */
$("#persona-selector").addEventListener("change", async () => {
  const id = $("#persona-selector").value;
  state.currentAssistant = id;
  if (state.current) {
    try {
      await api("/threads/" + state.current, { method: "PATCH", body: JSON.stringify({ assistant_id: id }) });
      const t = state.threads.find((x) => x.id === state.current);
      if (t) t.assistant_id = id;
      const a = state.assistants.find((x) => x.id === id);
      setStatus("Персона: " + (a ? a.name : id) + (a && a.voice ? " (озвучка: " + a.voice + ")" : ""));
    } catch (e) { setStatus("Персона: " + e.message); }
  }
  renderAssistants(); // синхронизировать чипы и sp-assistant
});

$("#sp-save").addEventListener("click", async () => {
  const a = state.assistants.find((x) => x.id === state.currentAssistant);
  if (!a) { setStatus("Выбери ассистента"); return; }
  const s = {
    temperature: parseFloat($("#sp-temp").value),
    top_p: parseFloat($("#sp-topp").value),
    frequency_penalty: parseFloat($("#sp-freq").value),
    presence_penalty: parseFloat($("#sp-pres").value),
    max_tokens: parseInt($("#sp-maxtok").value, 10),
    thinking: $("#sp-think").checked ? 1 : 0,
  };
  try {
    await api("/assistants/" + a.id, { method: "PUT", body: JSON.stringify(Object.assign({}, a, s)) });
    await loadAssistants();
    renderAssistants();
    setStatus("Ручки сохранены в ассистента «" + a.name + "»");
  } catch (e) { setStatus("Сохранение: " + e.message); }
});

let amCurrent = null;
function openAssistantModal(a) {
  amCurrent = a;
  $("#am-name").value = a ? a.name : "";
  $("#am-prompt").value = a ? (a.system_prompt || "") : "";
  $("#am-model").value = a ? (a.model || "") : "";
  $("#am-temp").value = a ? a.temperature : SP_DEFAULTS.temperature;
  $("#am-topp").value = a ? a.top_p : SP_DEFAULTS.top_p;
  $("#am-maxtok").value = a ? a.max_tokens : SP_DEFAULTS.max_tokens;
  $("#am-think").checked = a ? !!a.thinking : false;
  $("#am-delete").classList.toggle("hidden", !a || a.id === "default");
  $("#am-error").classList.add("hidden");
  $("#assistant-modal").classList.remove("hidden");
}

$("#am-close").addEventListener("click", () => $("#assistant-modal").classList.add("hidden"));

$("#am-save").addEventListener("click", async () => {
  const body = {
    name: $("#am-name").value.trim() || "Ассистент",
    system_prompt: $("#am-prompt").value,
    model: $("#am-model").value.trim(),
    temperature: parseFloat($("#am-temp").value) || SP_DEFAULTS.temperature,
    top_p: parseFloat($("#am-topp").value) || SP_DEFAULTS.top_p,
    max_tokens: parseInt($("#am-maxtok").value, 10) || SP_DEFAULTS.max_tokens,
    thinking: $("#am-think").checked ? 1 : 0,
  };
  try {
    if (amCurrent) await api("/assistants/" + amCurrent.id, { method: "PUT", body: JSON.stringify(body) });
    else await api("/assistants", { method: "POST", body: JSON.stringify(body) });
    await loadAssistants();
    renderAssistants();
    $("#assistant-modal").classList.add("hidden");
    setStatus("Ассистент сохранён");
  } catch (e) { $("#am-error").textContent = e.message; $("#am-error").classList.remove("hidden"); }
});

$("#am-delete").addEventListener("click", async () => {
  if (!amCurrent) return;
  try {
    await api("/assistants/" + amCurrent.id, { method: "DELETE" });
    if (state.currentAssistant === amCurrent.id) state.currentAssistant = "default";
    await loadAssistants();
    renderAssistants();
    $("#assistant-modal").classList.add("hidden");
    setStatus("Ассистент удалён");
  } catch (e) { $("#am-error").textContent = e.message; $("#am-error").classList.remove("hidden"); }
});

/* ---------- P1.5 A3v1: харнесс — конфиг rui-harness + журнал сессий ---------- */
/* Дефолты конфига = реальные прод-значения движка (llama-server Qwen3.5-9B-Q4_K_M на
 * 127.0.0.1:8081; сэмплинг как в проде хаба: temperature 0.7 / top_p 0.9 / max_tokens 4096).
 * Кнопка «Создать» при пустом конфиге подставляет их в форму — пользователь ещё жмёт «Сохранить». */
const HARNESS_DEFAULTS = {
  provider: { baseUrl: "http://127.0.0.1:8081", model: "Qwen3.5-9B-Q4_K_M" },
  sampling: { temperature: 0.7, top_p: 0.9, max_tokens: 4096 },
};

let harnessCfgLoaded = false;

/* Честный текст ошибки: FastAPI отдаёт {"detail": "..."} — показываем detail, а не весь JSON. */
function errDetail(e) {
  const t = String((e && e.message) || e || "");
  try { const j = JSON.parse(t); if (j && typeof j.detail === "string") return j.detail; } catch (_) { /* не JSON */ }
  if (/failed to fetch|networkerror|load failed/i.test(t)) return "сервер недоступен (сеть)";
  return t;
}

function harnessMsg(text) { const el = $("#h-msg"); el.textContent = text || ""; el.classList.toggle("hidden", !text); }
function harnessError(text) { const el = $("#h-error"); el.textContent = text || ""; el.classList.toggle("hidden", !text); harnessMsg(""); }
function harnessClear() { harnessMsg(""); harnessError(""); }

function fillHarnessForm(cfg) {
  const p = (cfg && cfg.provider) || {};
  const s = (cfg && cfg.sampling) || {};
  $("#h-base-url").value = typeof p.baseUrl === "string" ? p.baseUrl : "";
  $("#h-model").value = typeof p.model === "string" ? p.model : "";
  $("#h-temp").value = (s.temperature !== undefined && s.temperature !== null) ? s.temperature : "";
  $("#h-topp").value = (s.top_p !== undefined && s.top_p !== null) ? s.top_p : "";
  $("#h-maxtok").value = (s.max_tokens !== undefined && s.max_tokens !== null) ? s.max_tokens : "";
  $("#h-tools").value = Array.isArray(cfg && cfg.tools) ? cfg.tools.join("\n") : "";
  const pr = cfg && cfg.prompts;
  $("#h-prompts").value = typeof pr === "string" ? pr : (pr ? JSON.stringify(pr, null, 2) : "");
  const b = cfg && cfg.budget;
  $("#h-budget").value = (b && typeof b === "object" && !Array.isArray(b))
    ? Object.entries(b).map(([k, v]) => k + "=" + v).join("\n") : "";
}

/* Собрать конфиг из формы. Пустые секции не отправляются (PUT частичный — сервер хранит секции поштучно). */
function collectHarnessConfig() {
  const cfg = {};
  const baseUrl = $("#h-base-url").value.trim();
  const model = $("#h-model").value.trim();
  if (baseUrl || model) cfg.provider = { baseUrl, model };
  const samp = {};
  if ($("#h-temp").value !== "") samp.temperature = parseFloat($("#h-temp").value);
  if ($("#h-topp").value !== "") samp.top_p = parseFloat($("#h-topp").value);
  if ($("#h-maxtok").value !== "") samp.max_tokens = parseInt($("#h-maxtok").value, 10);
  if (Object.keys(samp).length) cfg.sampling = samp;
  const tools = $("#h-tools").value.split("\n").map((x) => x.trim()).filter(Boolean);
  if (tools.length) cfg.tools = tools;
  const pr = $("#h-prompts").value;
  if (pr.trim()) cfg.prompts = pr;
  const budget = {};
  for (const line of $("#h-budget").value.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    const idx = s.indexOf("=");
    if (idx < 1) throw new Error("budget: строка «" + s + "» — нужен формат ключ=целое");
    const k = s.slice(0, idx).trim();
    const v = parseInt(s.slice(idx + 1).trim(), 10);
    if (!k || !Number.isFinite(v)) throw new Error("budget: строка «" + s + "» — нужно ключ=целое число");
    budget[k] = v;
  }
  if (Object.keys(budget).length) cfg.budget = budget;
  return cfg;
}

async function loadHarnessConfig() {
  harnessClear();
  const btn = $("#h-load");
  btn.disabled = true; btn.textContent = "Загрузка…";
  try {
    const data = await api("/harness/config");
    const cfg = data.config || {};
    const empty = !Object.keys(cfg).length;
    $("#h-config-empty").classList.toggle("hidden", !empty);
    $("#h-config-form").classList.toggle("hidden", empty);
    $("#h-save").disabled = empty;
    harnessCfgLoaded = !empty;
    if (!empty) fillHarnessForm(cfg);
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return; // api() уже показал форму входа
    harnessError("Не удалось загрузить конфиг: " + errDetail(e));
  } finally {
    btn.disabled = false; btn.textContent = "Загрузить";
  }
}

async function saveHarnessConfig() {
  if (!harnessCfgLoaded && $("#h-config-form").classList.contains("hidden")) {
    harnessError("Конфиг не задан — нажми «Создать» или «Загрузить»");
    return;
  }
  harnessClear();
  let cfg;
  try { cfg = collectHarnessConfig(); } catch (e) { harnessError(e.message); return; }
  const btn = $("#h-save");
  btn.disabled = true; btn.textContent = "Сохранение…";
  try {
    const r = await api("/harness/config", { method: "PUT", body: JSON.stringify({ config: cfg }) });
    const sections = (r && r.sections) || [];
    harnessMsg("Сохранено: " + (sections.length ? sections.join(", ") : "нет секций"));
    await loadHarnessConfig(); // перечитать — сервер источник истины
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    harnessError(errDetail(e)); // 400 → честный detail сервера; сеть/5xx → текст ошибки
  } finally {
    btn.disabled = false; btn.textContent = "Сохранить";
  }
}

/* ---------- журнал ---------- */
function truncate(s, n) { s = String(s == null ? "" : s); return s.length > n ? s.slice(0, n) + "…" : s; }

function fmtTs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n)) return String(ts);
  try { return new Date(n * 1000).toLocaleString("ru-RU"); } catch (e) { return String(ts); }
}

/* metrics: объект → turns/tokens; битая строка (сервер отдаёт как есть) → показать как есть. */
function metricsText(m) {
  if (m === null || m === undefined) return "—";
  if (typeof m === "object") {
    const parts = [];
    if (m.turns !== undefined) parts.push("turns " + m.turns);
    if (m.tokens !== undefined) parts.push("tokens " + m.tokens);
    if (!parts.length) return truncate(JSON.stringify(m), 60);
    return parts.join(" · ");
  }
  return truncate(String(m), 60);
}

async function loadJournal() {
  $("#h-journal-error").classList.add("hidden");
  const btn = $("#h-refresh");
  btn.disabled = true; btn.textContent = "Обновление…";
  try {
    const data = await api("/harness/journal?limit=50");
    const items = (data && data.items) || [];
    $("#h-journal-empty").classList.toggle("hidden", items.length > 0);
    $("#h-table-wrap").classList.toggle("hidden", !items.length);
    const tb = $("#h-journal-body");
    tb.innerHTML = "";
    for (const it of items) {
      const tr = document.createElement("tr");
      const cells = [
        [fmtTs(it.ts), ""],
        [it.session_id, it.session_id],
        [it.kind, it.kind],
        [truncate(it.summary, 80), it.summary || ""],
        [metricsText(it.metrics), (it.metrics && typeof it.metrics === "object") ? JSON.stringify(it.metrics) : String(it.metrics == null ? "" : it.metrics)],
      ];
      for (const [text, title] of cells) {
        const td = document.createElement("td");
        td.textContent = text;
        if (title) td.title = title;
        tr.appendChild(td);
      }
      tb.appendChild(tr);
    }
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    const el = $("#h-journal-error");
    el.textContent = "Журнал: " + errDetail(e);
    el.classList.remove("hidden");
  } finally {
    btn.disabled = false; btn.textContent = "Обновить";
  }
}

function showHarnessTab(which) {
  $("#h-tab-config").classList.toggle("active", which === "config");
  $("#h-tab-journal").classList.toggle("active", which === "journal");
  $("#h-pane-config").classList.toggle("hidden", which !== "config");
  $("#h-pane-journal").classList.toggle("hidden", which !== "journal");
  if (which === "journal") loadJournal();
}

function openHarnessModal() {
  $("#harness-modal").classList.remove("hidden");
  showHarnessTab("config");
  loadHarnessConfig();
}

$("#btn-harness").addEventListener("click", openHarnessModal);
$("#h-close").addEventListener("click", () => $("#harness-modal").classList.add("hidden"));
$("#h-tab-config").addEventListener("click", () => showHarnessTab("config"));
$("#h-tab-journal").addEventListener("click", () => showHarnessTab("journal"));
$("#h-load").addEventListener("click", loadHarnessConfig);
$("#h-save").addEventListener("click", saveHarnessConfig);
$("#h-refresh").addEventListener("click", loadJournal);
$("#h-create").addEventListener("click", () => {
  fillHarnessForm(HARNESS_DEFAULTS);
  $("#h-config-empty").classList.add("hidden");
  $("#h-config-form").classList.remove("hidden");
  $("#h-save").disabled = false;
  harnessCfgLoaded = true; // форма заполнена дефолтами — сохранение осмысленно
  harnessClear();
  harnessMsg("Подставлены дефолты движка — проверь и нажми «Сохранить»");
});

/* ---------- P2 H2: watchdog — лента событий (GET /hub/watchdog/status) ---------- */
/* Read-only виджет состояния watchdog-каталога. Паттерн — как у харнесса: честные ошибки
 * (503 → понятная надпись), пустое состояние, disabled кнопки на время загрузки. */

/* UTC-ts из имени отчёта → «ДД.ММ.ГГГГ, ЧЧ:ММ UTC» (всегда UTC — отчёты пишутся в UTC). */
function fmtRunTs(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return d.toLocaleString("ru-RU", { timeZone: "UTC", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) + " UTC";
  } catch (e) { return String(iso); }
}

function wdStatusClass(s) {
  return s === "ok" ? "wd-st-ok" : s === "warn" ? "wd-st-warn" : s === "fail" ? "wd-st-fail" : "wd-st-unknown";
}

function renderWatchdog(d) {
  const checks = (d && d.checks) || [];
  const reports = (d && d.reports) || [];
  const hasData = checks.length > 0 || reports.length > 0;
  $("#wd-empty").classList.toggle("hidden", hasData);
  $("#wd-summary").classList.toggle("hidden", !hasData);
  $("#wd-checks-wrap").classList.toggle("hidden", !checks.length);

  $("#wd-ok-n").textContent = String((d && d.ok) || 0);
  $("#wd-warn-n").textContent = String((d && d.warn) || 0);
  $("#wd-fail-n").textContent = String((d && d.fail) || 0);
  $("#wd-last-run").textContent = fmtRunTs(d && d.last_run_ts);

  const tb = $("#wd-checks-body");
  tb.innerHTML = "";
  for (const c of checks) {
    const tr = document.createElement("tr");
    const tdName = document.createElement("td");
    tdName.textContent = c.name;
    tdName.title = c.name;
    const tdStatus = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = "wd-st " + wdStatusClass(c.status);
    badge.textContent = c.status;
    if (c.consecutive_fails) badge.title = "подряд неудачных прогонов: " + c.consecutive_fails;
    tdStatus.appendChild(badge);
    const tdDetail = document.createElement("td");
    tdDetail.textContent = truncate(c.detail || "—", 120);
    if (c.detail) tdDetail.title = c.detail;
    tr.appendChild(tdName); tr.appendChild(tdStatus); tr.appendChild(tdDetail);
    tb.appendChild(tr);
  }

  const det = $("#wd-report-details");
  if (d && d.last_report_name && d.report_excerpt) {
    det.classList.remove("hidden");
    $("#wd-report-summary").textContent = "Последний отчёт: " + d.last_report_name;
    $("#wd-report-text").textContent = d.report_excerpt;
  } else {
    det.classList.add("hidden");
  }

  const ul = $("#wd-reports");
  ul.innerHTML = "";
  $("#wd-reports-wrap").classList.toggle("hidden", !reports.length);
  for (const rep of reports) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    const nameSpan = document.createElement("span");
    nameSpan.textContent = rep.name.replace(/^watchdog-|\.md$/g, "");
    const timeSpan = document.createElement("span");
    timeSpan.className = "wd-r-time";
    timeSpan.textContent = fmtRunTs(rep.ts);
    btn.appendChild(nameSpan); btn.appendChild(timeSpan);
    btn.addEventListener("click", () => loadWatchdogReport(rep.name, btn));
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

async function loadWatchdog() {
  $("#wd-error").classList.add("hidden");
  const btn = $("#wd-refresh");
  btn.disabled = true; btn.textContent = "Обновление…"; // защита от двойного клика
  try {
    const d = await api("/watchdog/status");
    renderWatchdog(d);
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return; // api() уже показал форму входа
    const el = $("#wd-error");
    el.textContent = "Watchdog недоступен: " + errDetail(e); // 503 → честный detail сервера
    el.classList.remove("hidden");
  } finally {
    btn.disabled = false; btn.textContent = "Обновить";
  }
}

async function loadWatchdogReport(name, btn) {
  if (btn) btn.disabled = true;
  try {
    const d = await api("/watchdog/report?name=" + encodeURIComponent(name));
    const det = $("#wd-report-details");
    det.classList.remove("hidden");
    det.open = true;
    $("#wd-report-summary").textContent = "Отчёт: " + d.name;
    $("#wd-report-text").textContent = d.excerpt;
    det.scrollIntoView({ block: "nearest" });
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    const el = $("#wd-error");
    el.textContent = "Отчёт: " + errDetail(e);
    el.classList.remove("hidden");
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openWatchdogModal() {
  $("#watchdog-modal").classList.remove("hidden");
  loadWatchdog();
}

$("#btn-watchdog").addEventListener("click", openWatchdogModal);
$("#wd-close").addEventListener("click", () => $("#watchdog-modal").classList.add("hidden"));
$("#wd-refresh").addEventListener("click", loadWatchdog);

/* ---------- P2 V2: агент — оркестрация и дерево прогресса (SSE /hub/agent/run/stream) ---------- */
/* Дерево: корень = задача, ветки = субагенты (статусы + метрики), верификатор — отдельный узел.
 * Прогресс живой через SSE (события plan/subagent_start/subagent_done/verify/final от сервера);
 * финальный ответ — обычный текст (markdown). Защита от двойного клика: disabled + флаг ag.running.
 * Пустое/ошибка-состояния честные; мобильная вёрстка — overflow-x + стекирование веток (styles.css). */
const ag = { running: false, abortCtrl: null };

const AG_STATUS_LABEL = { wait: "ожидание", running: "выполняется", done: "готово", error: "ошибка" };
const AG_DOT_CLASS = { wait: "ag-st-wait", running: "ag-st-run", done: "ag-st-ok", error: "ag-st-fail" };

function agStatus(text) { $("#ag-status").textContent = text || ""; }
function agError(text) { const el = $("#ag-error"); el.textContent = text || ""; el.classList.toggle("hidden", !text); }

function agMakeNode(kind, title, subText) {
  const node = document.createElement("div");
  node.className = "ag-node ag-" + kind;
  const dot = document.createElement("span");
  dot.className = "ag-dot ag-st-wait";
  const body = document.createElement("div");
  body.className = "ag-node-body";
  const titleEl = document.createElement("div");
  titleEl.className = "ag-node-title";
  titleEl.textContent = title;
  const badge = document.createElement("span");
  badge.className = "ag-st-badge ag-b-wait";
  badge.textContent = "ожидание";
  titleEl.appendChild(badge);
  const sub = document.createElement("div");
  sub.className = "ag-node-sub";
  sub.textContent = subText || "";
  const act = document.createElement("div");
  act.className = "ag-node-act";
  const metrics = document.createElement("div");
  metrics.className = "ag-node-metrics";
  body.appendChild(titleEl); body.appendChild(sub); body.appendChild(act); body.appendChild(metrics);
  node.appendChild(dot); node.appendChild(body);
  node._dot = dot; node._badge = badge; node._sub = sub; node._act = act; node._metrics = metrics;
  return node;
}

function agSetNode(node, status, metricsText) {
  if (!node) return;
  node._dot.className = "ag-dot " + (AG_DOT_CLASS[status] || "ag-st-wait");
  node._badge.className = "ag-st-badge ag-b-" + status;
  node._badge.textContent = AG_STATUS_LABEL[status] || status;
  if (metricsText !== undefined && metricsText !== null) node._metrics.textContent = metricsText;
}

function agBranchEl(id) { return document.querySelector('[data-ag-branch="' + id + '"]'); }
function agSetBranch(id, status, metricsText) { agSetNode(agBranchEl(id), status, metricsText); }

function agMetricsText(m) {
  if (!m) return "";
  return "turns " + (m.turns !== undefined ? m.turns : "—") + " · tokens " + (m.tokens !== undefined ? m.tokens : "—") + " · " + (m.seconds !== undefined ? m.seconds : "—") + " с";
}

function agRenderTreeStart(task, orchestrate, verify) {
  const tree = $("#ag-tree");
  tree.innerHTML = "";
  const root = agMakeNode("root", "Задача", task);
  agSetNode(root, "running");
  tree.appendChild(root);
  if (orchestrate) {
    const branches = document.createElement("div");
    branches.className = "ag-branches";
    branches.id = "ag-branches";
    tree.appendChild(branches);
  }
  if (verify) {
    const vNode = agMakeNode("verify", "Верификатор", "проверка финального ответа");
    vNode.id = "ag-verify-node";
    tree.appendChild(vNode);
  }
  $("#ag-tree-wrap").classList.remove("hidden");
  $("#ag-tree-details").open = true; // сворачиваемое дерево, по умолчанию развёрнуто
  $("#ag-tree-summary").textContent = orchestrate ? "Дерево прогресса" : "Ход прогона";
}

function agRenderAnswer(answer, metrics) {
  const el = $("#ag-answer");
  el.classList.remove("hidden");
  el.innerHTML = "";
  const title = document.createElement("div");
  title.className = "ag-answer-title";
  title.textContent = "Финальный ответ";
  el.appendChild(title);
  const body = document.createElement("div");
  renderMarkdown(body, answer || "");
  el.appendChild(body);
  if (metrics) {
    const meta = document.createElement("div");
    meta.className = "meta";
    const parts = [(metrics.tokens || 0) + " токенов", (metrics.seconds || 0) + " с", "turns " + (metrics.turns || 0)];
    const sa = (metrics.subagents || []).map((s) => "#" + (s.id + 1) + " " + s.status + " " + s.tokens + "т/" + s.seconds + "с");
    if (sa.length) parts.push(sa.join(" · "));
    meta.textContent = parts.join(" · ");
    el.appendChild(meta);
  }
}

function agHandleEvent(ev) {
  switch (ev.type) {
    case "plan": {
      const branches = $("#ag-branches");
      if (ev.fallback) {
        agStatus("План не принят (" + (ev.reason || "причина не указана") + ") — обычный прогон агента");
        if (branches) {
          const node = agMakeNode("branch", "Субагент 1 (fallback)", "");
          node.dataset.agBranch = "0";
          branches.appendChild(node);
        }
      } else {
        agStatus("План: " + ev.subtasks.length + " подзадач — запускаю параллельно");
        if (branches) {
          ev.subtasks.forEach((t, i) => {
            const node = agMakeNode("branch", "Субагент " + (i + 1), t);
            node.dataset.agBranch = String(i);
            branches.appendChild(node);
          });
        }
      }
      break;
    }
    case "subagent_start":
      agSetBranch(ev.subagent_id, "running");
      agStatus("Субагент " + (ev.subagent_id + 1) + ": выполняется…");
      break;
    case "subagent_event": {
      // живая активность ветки: последний тулз/шаг модели (tooltip + строка активности)
      const node = agBranchEl(ev.subagent_id);
      if (!node) break;
      if (ev.kind === "tool_start") node._act.textContent = "тулз: " + (ev.tool || "");
      else if (ev.kind === "tool_done") node._act.textContent = "тулз " + (ev.tool || "") + (ev.ok ? " — ок" : " — ошибка");
      else if (ev.kind === "model_done") node._act.textContent = "шаг модели " + (ev.step || "");
      node._sub.title = node._act.textContent || "";
      break;
    }
    case "subagent_done":
      agSetBranch(ev.subagent_id, ev.status === "ok" ? "done" : "error", agMetricsText(ev.metrics));
      agStatus("Субагент " + (ev.subagent_id + 1) + ": " + (ev.status === "ok" ? "готово" : "ошибка"));
      break;
    case "aggregate_start":
      agStatus("Сводка результатов…");
      break;
    case "verify_start":
      agSetNode($("#ag-verify-node"), "running");
      agStatus("Верификатор проверяет ответ…");
      break;
    case "reaggregate":
      agStatus("Верификатор отклонил ответ — повторная сводка…");
      break;
    case "verify": {
      const vNode = $("#ag-verify-node");
      if (vNode) {
        agSetNode(vNode, ev.verdict === "ok" ? "done" : "error", ev.verdict ? "verdict: " + ev.verdict : "вердикт: —");
        vNode._sub.textContent = ev.reason || "";
        if (ev.retried) vNode._sub.textContent += " (повторная сводка выполнена)";
      }
      agStatus(ev.verdict === "ok" ? "Верификатор: ok" : "Верификатор: " + (ev.verdict || "ошибка"));
      break;
    }
    case "final":
      agSetNode($("#ag-tree").querySelector(".ag-root"), "done");
      agRenderAnswer(ev.answer, ev.metrics);
      agStatus("");
      break;
    case "error":
      throw new Error(ev.detail || "неизвестная ошибка");
  }
}

async function runAgent() {
  if (ag.running) return; // защита от двойного клика
  const task = $("#ag-task").value.trim();
  if (!task) { agStatus("Введи задачу"); return; }
  const orchestrate = $("#ag-orchestrate").checked;
  const verify = $("#ag-verify").checked;
  ag.running = true;
  $("#ag-run").disabled = true;
  $("#ag-stop").classList.remove("hidden");
  agError("");
  agStatus("Запуск…");
  const ansEl = $("#ag-answer");
  ansEl.classList.add("hidden");
  ansEl.innerHTML = "";
  agRenderTreeStart(task, orchestrate, verify);
  ag.abortCtrl = new AbortController();
  try {
    const headers = { "Content-Type": "application/json" };
    if (state.token) headers["Authorization"] = "Bearer " + state.token;
    const r = await fetch(API + "/agent/run/stream", {
      method: "POST", headers,
      body: JSON.stringify({ message: task, orchestrate, verify }),
      signal: ag.abortCtrl.signal,
    });
    if (r.status === 401) { showAuth("Сессия истекла — войди заново"); throw new Error("unauthorized"); }
    if (!r.ok) throw new Error((await r.text()) || "HTTP " + r.status);
    await readSSE(r, agHandleEvent);
  } catch (e) {
    if (e.name === "AbortError") {
      agStatus("остановлено");
    } else if (!String(e.message).includes("unauthorized")) {
      agError(errDetail(e)); // честный текст ошибки (detail сервера / сеть)
      agStatus("");
      agSetNode($("#ag-tree").querySelector(".ag-root"), "error");
    }
  } finally {
    ag.running = false;
    ag.abortCtrl = null;
    $("#ag-run").disabled = false;
    $("#ag-stop").classList.add("hidden");
  }
}

function openAgentModal() {
  $("#agent-modal").classList.remove("hidden");
  agError("");
  agStatus("");
}

$("#btn-agent").addEventListener("click", openAgentModal);
$("#ag-close").addEventListener("click", () => {
  if (ag.running && ag.abortCtrl) ag.abortCtrl.abort(); // закрытие модала останавливает прогон
  $("#agent-modal").classList.add("hidden");
});
$("#ag-run").addEventListener("click", runAgent);
$("#ag-stop").addEventListener("click", () => { if (ag.abortCtrl) ag.abortCtrl.abort(); });

/* ---------- P2 G3: голосовой UI — STT-кнопка (запись → расшифровка) и TTS-кнопка (озвучка) ---------- */
/* Микрофон: getUserMedia → MediaRecorder (webm/opus) → base64 → POST /hub/voice/stt →
 * текст встаёт В ПОЛЕ ВВОДА (НЕ авто-отправка: пользователь редактирует и отправляет сам).
 * Честные состояния: отказ разрешения → «микрофон недоступен, разреши в настройках браузера»
 * + кнопка disabled; холодный старт воркера → «Загружается модель…»; ошибки 503/422/413/504 →
 * понятная надпись, текст в поле НЕ теряется. Повторное нажатие во время записи/расшифровки
 * заблокировано (disabled + флаги voice.recording/voice.transcribing); остановка записи —
 * voice-stop-button. Озвучка: tts-button у сообщения ассистента → POST /hub/voice/tts →
 * audio/wav → Audio element; во время синтеза кнопка disabled («…синтезирую»), во время
 * воспроизведения — «⏹ стоп». Одновременно — один голосовой op (флаги ниже). */
const voice = {
  recording: false,     // идёт запись (mic disabled, показан индикатор + стоп)
  cancelled: false,     // Этап 5: запись отменена кнопкой «× Отмена» — без STT
  transcribing: false,  // идёт расшифровка STT (mic disabled)
  synthesizing: false,  // идёт синтез TTS (кнопка disabled)
  denied: false,        // микрофон недоступен (отказ/нет поддержки) — кнопка выключена
  recorder: null,
  chunks: [],
  stream: null,
  timerId: null,
  startedAt: 0,
  audio: null,          // текущий Audio (озвучка)
  playBtn: null,        // кнопка, показывающая «⏹ стоп»
};

function micSupported() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && typeof MediaRecorder !== "undefined");
}

/* MediaRecorder: выбираем первый поддерживаемый формат (сервер декодирует PyAV: webm/opus и др.). */
function pickRecorderMime() {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  for (const m of candidates) {
    try { if (MediaRecorder.isTypeSupported(m)) return m; } catch (e) { /* браузер без isTypeSupported */ }
  }
  return null;
}

function fmtTimer(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

/* Честный текст ошибки голосовых ручек (статусы сервера: 413/422/503/504). */
function voiceErrText(r, bodyText) {
  let detail = "";
  try { const j = JSON.parse(bodyText); if (j && j.detail) detail = String(j.detail); } catch (e) { /* не JSON */ }
  if (r.status === 413) return "запись слишком длинная (максимум 25 МБ)";
  if (r.status === 422) return "не удалось расшифровать: " + (detail || "некорректное аудио");
  if (r.status === 503) return "голосовой движок недоступен — попробуй позже";
  if (r.status === 504) return "голосовой движок не успел — попробуй запись покороче";
  return "ошибка " + r.status + (detail ? ": " + detail : "");
}

async function voiceFetch(path, body) {
  const headers = { "Content-Type": "application/json" };
  if (state.token) headers["Authorization"] = "Bearer " + state.token;
  return fetch(API + path, { method: "POST", headers, body: JSON.stringify(body) });
}

function micDeny(text) {
  voice.denied = true;
  $("#mic-button").disabled = true;
  setStatus(text);
  uiToast(text, "err"); // Этап 5: честный тост вместо тихого статуса
}

async function startRecording() {
  if (voice.recording || voice.transcribing || voice.denied) return; // блокировка повторного нажатия (флаги)
  if (!micSupported()) { micDeny("Микрофон недоступен: браузер не поддерживает MediaRecorder"); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    micDeny("Микрофон недоступен: " + ((e && e.message) || "отказ в правах — разреши в настройках браузера"));
    return;
  }
  const mime = pickRecorderMime();
  if (!mime) {
    stream.getTracks().forEach((t) => t.stop());
    micDeny("Микрофон недоступен: браузер не поддерживает запись аудио");
    return;
  }
  voice.stream = stream;
  voice.chunks = [];
  const rec = new MediaRecorder(stream, { mimeType: mime });
  voice.recorder = rec;
  rec.ondataavailable = (ev) => { if (ev.data && ev.data.size) voice.chunks.push(ev.data); };
  rec.onstop = () => handleRecordingStop();
  try { rec.start(); } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    voice.recorder = null; voice.stream = null;
    setStatus("Не удалось начать запись: " + e.message);
    return;
  }
  voice.recording = true;
  voice.startedAt = Date.now();
  $("#mic-button").disabled = true; // повторное нажатие заблокировано (disabled + флаг)
  $("#mic-button").classList.add("recording"); // Этап 5: красный индикатор записи (CSS #mic-button.recording)
  $("#voice-stop-button").classList.remove("hidden");
  $("#voice-cancel-button").classList.remove("hidden"); // Этап 5: «× Отмена» — сброс записи без STT
  $("#voice-rec-indicator").classList.remove("hidden");
  $("#voice-rec-timer").textContent = "0:00";
  voice.timerId = setInterval(() => {
    const elapsed = Date.now() - voice.startedAt;
    $("#voice-rec-timer").textContent = fmtTimer(elapsed);
    // Этап 5: лимит 120 с — авто-стоп (запись уходит на расшифровку, как «Готово»).
    if (elapsed >= 120000) {
      setStatus("Лимит 120 с — запись остановлена");
      stopRecording();
    }
  }, 250);
  setStatus("Идёт запись… по окончании нажми «⏹ стоп»");
}

function stopRecording() {
  if (!voice.recording || !voice.recorder) return;
  if (voice.timerId) { clearInterval(voice.timerId); voice.timerId = null; }
  try { voice.recorder.stop(); } catch (e) { /* уже остановлен — onstop отработает очистку */ }
}

/* Этап 5: «× Отмена» — остановить запись и выбросить её без STT (voice.cancelled). */
function cancelRecording() {
  if (!voice.recording || !voice.recorder) return;
  voice.cancelled = true;
  if (voice.timerId) { clearInterval(voice.timerId); voice.timerId = null; }
  try { voice.recorder.stop(); } catch (e) { /* уже остановлен — onstop отработает очистку */ }
}

/* Этап 5: blob → base64 через ArrayBuffer + btoa чанками по 0x8000 байт:
 * один вызов btoa на большом бинарном строке переполняет стек. */
async function blobToBase64Chunked(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(",")[1] || "");
    fr.onerror = () => reject(new Error("FileReader: не удалось прочитать запись"));
    fr.readAsDataURL(blob);
  });
}

/* Текст расшифровки встаёт в поле ввода; авто-отправки НЕТ — пользователь редактирует сам. */
function insertTranscript(text) {
  const input = $("#input");
  const cur = input.value.trim();
  input.value = cur ? cur + " " + text : text;
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 160) + "px";
  input.focus();
  setStatus("Расшифровка готова — проверь текст и отправь сам");
}

async function handleRecordingStop() {
  voice.recording = false;
  const rec = voice.recorder;
  voice.recorder = null;
  $("#voice-stop-button").classList.add("hidden");
  $("#voice-cancel-button").classList.add("hidden");
  $("#voice-rec-indicator").classList.add("hidden");
  $("#mic-button").classList.remove("recording");
  if (voice.stream) { voice.stream.getTracks().forEach((t) => t.stop()); voice.stream = null; }
  const mime = (rec && rec.mimeType) || "audio/webm";
  const blob = new Blob(voice.chunks, { type: mime });
  voice.chunks = [];
  if (voice.cancelled) { // Этап 5: «× Отмена» — запись выброшена, STT не вызывается
    voice.cancelled = false;
    $("#mic-button").disabled = voice.denied;
    setStatus("Запись отменена");
    return;
  }
  if (!blob.size) {
    $("#mic-button").disabled = voice.denied;
    setStatus("Запись пустая — попробуй ещё раз");
    return;
  }
  voice.transcribing = true;
  $("#mic-button").disabled = true;
  $("#mic-button").title = "Распознаю…";
  $("#voice-stt-label").classList.remove("hidden"); // Этап 5: подпись «Распознаю…»
  setStatus("Распознаю…");
  // Холодный старт voice-воркера (~1–2 с, первый запрос): честно предупреждаем.
  const coldTimer = setTimeout(() => {
    if (voice.transcribing) setStatus("Загружается модель… первый запрос может занять пару секунд");
  }, 1500);
  try {
    let sttText = "";
    if (LOCAL.active) {
      // Этап 5: local-mode — JSON-транспорт через прокси демона (контракт проверен на сервере):
      // POST /hub/voice/stt {audio_b64, language:'ru'} → {text, ...}. Content-Type ставит dfetch
      // (application/json); base64 — чанками по 0x8000 (см. blobToBase64Chunked).
      const b64 = await blobToBase64Chunked(blob);
      const data = await dfetch("/hub/voice/stt", {
        method: "POST",
        body: JSON.stringify({ audio_b64: b64, language: "ru" }),
      });
      sttText = String((data && data.text) || "").trim();
    } else {
      // Хаб-режим: прежний путь (P2 G3) — не трогаем.
      const b64 = await blobToBase64(blob);
      const r = await voiceFetch("/voice/stt", { audio_b64: b64 });
      const bodyText = await r.text();
      if (r.status === 401) { showAuth("Сессия истекла — войди заново"); return; }
      if (!r.ok) { uiToast("Расшифровка: " + voiceErrText(r, bodyText), "err"); return; }
      let data = null;
      try { data = JSON.parse(bodyText); } catch (e) { data = null; }
      sttText = String((data && data.text) || "").trim();
    }
    if (!sttText) { uiToast("Не расслышал текст — попробуй записать ещё раз", "err"); return; }
    insertTranscript(sttText);
  } catch (e) {
    // Этап 5: честные ошибки (статусы приложены dfetch'ем): 503 — STT не установлен,
    // 413 — слишком длинное аудио, 422/502 — detail сервера, прочее — текст ошибки/сети.
    const st = e && e.status;
    let detail = "";
    try { const j = JSON.parse((e && e.bodyText) || ""); if (j && j.detail) detail = String(j.detail); } catch (err) { /* не JSON */ }
    if (st === 503) uiToast("STT ещё не установлен на сервере", "err");
    else if (st === 413) uiToast("Аудио больше 25 МБ — сделай запись короче", "err");
    else if (st === 422 || st === 502) uiToast("Расшифровка: " + (detail || ((e && e.message) || "сервер недоступен")), "err");
    else if (st === 401) showAuth("Сессия истекла — войди заново");
    else uiToast("Расшифровка: " + ((e && e.message) || "сервер недоступен (сеть)"), "err");
  } finally {
    clearTimeout(coldTimer);
    voice.transcribing = false;
    $("#mic-button").disabled = voice.denied;
    $("#mic-button").title = "Голосовой ввод: нажми, чтобы записать; стоп — ✓ Готово";
    $("#voice-stt-label").classList.add("hidden");
  }
}

/* ---------- озвучка (TTS) ---------- */
function stopPlayback() {
  if (voice.audio) {
    try { voice.audio.pause(); } catch (e) { /* уже остановлен */ }
    voice.audio = null;
  }
  if (voice.playBtn) {
    voice.playBtn.textContent = "▶︎ озвучить";
    voice.playBtn.classList.remove("playing");
    voice.playBtn = null;
  }
}

async function speakMessage(btn, text) {
  if (voice.synthesizing) return; // повторный клик во время синтеза заблокирован
  if (voice.audio) stopPlayback(); // предыдущее воспроизведение останавливаем
  const clean = String(text || "").trim();
  if (!clean) { setStatus("Нечего озвучивать"); return; }
  const limited = clean.length > 5000 ? clean.slice(0, 5000) : clean; // лимит сервера TTS — 5000 символов
  voice.synthesizing = true;
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = "…синтезирую";
  setStatus("Синтезирую…");
  try {
    // Голосовой профиль персоны треда (P2 G4); пусто → дефолт бэкенда (ru_RU-denis-medium).
    const a = state.assistants.find((x) => x.id === state.currentAssistant);
    const body = { text: limited };
    if (a && a.voice) body.voice = a.voice;
    const r = await voiceFetch("/voice/tts", body);
    if (r.status === 401) { showAuth("Сессия истекла — войди заново"); throw new Error("unauthorized"); }
    if (!r.ok) { const t = await r.text(); throw new Error(voiceErrText(r, t)); }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    voice.audio = audio;
    voice.playBtn = btn;
    const reset = () => {
      btn.textContent = prev;
      btn.classList.remove("playing");
      if (voice.playBtn === btn) voice.playBtn = null;
      if (voice.audio === audio) voice.audio = null;
      URL.revokeObjectURL(url);
    };
    audio.onended = () => { reset(); setStatus(""); };
    audio.onerror = () => { reset(); setStatus("Не удалось воспроизвести аудио"); };
    await audio.play();
    btn.textContent = "⏹ стоп";
    btn.classList.add("playing");
    btn.disabled = false;
    setStatus("");
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    setStatus("Озвучка: " + errDetail(e));
    btn.textContent = prev;
    btn.classList.remove("playing");
  } finally {
    voice.synthesizing = false;
    if (!btn.classList.contains("playing")) btn.disabled = false;
  }
}

$("#mic-button").addEventListener("click", startRecording);
$("#voice-stop-button").addEventListener("click", stopRecording);
$("#voice-cancel-button").addEventListener("click", cancelRecording); // Этап 5: «× Отмена»

/* ---------- отправка + стрим ---------- */
async function readSSE(resp, onEvent) {
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6);
        if (data === "[DONE]") return;
        onEvent(JSON.parse(data));
      }
    }
  }
}

async function sendMessage(text, viaStream = true) {
  if (!state.current) {
    const t = await api("/threads", { method: "POST", body: JSON.stringify({ title: text.slice(0, 40), assistant_id: state.currentAssistant }) });
    state.threads.unshift(t);
    state.current = t.id;
    $("#chat-title").textContent = t.title;
    renderThreads();
  }
  const box = $("#messages");
  if (box.querySelector(".empty")) box.innerHTML = "";

  // оптимистичный показ сообщения пользователя (DSH UI: .msg-user + .bubble-user)
  const userEl = document.createElement("div");
  userEl.className = "msg msg-user";
  const userBubble = document.createElement("div");
  userBubble.className = "bubble-user";
  userBubble.textContent = text;
  userEl.appendChild(userBubble);
  box.appendChild(userEl);
  box.scrollTop = box.scrollHeight;

  if (!viaStream) {
    const data = await api("/threads/" + state.current + "/messages", { method: "POST", body: JSON.stringify(Object.assign({ content: text }, samplingPayload())) });
    box.appendChild(messageEl(data.assistant_message));
    box.scrollTop = box.scrollHeight;
    return;
  }

  state.streaming = true;
  $("#btn-send").classList.add("hidden");
  $("#btn-stop").classList.remove("hidden");
  setStatus("генерация…");

  const asstEl = document.createElement("div");
  asstEl.className = "msg msg-assistant stream-cursor";
  const asstBody = document.createElement("div");
  asstEl.appendChild(asstBody);
  box.appendChild(asstEl);

  state.abortCtrl = new AbortController();
  let acc = "";
  try {
    const headers = { "Content-Type": "application/json" };
    if (state.token) headers["Authorization"] = "Bearer " + state.token;
    const r = await fetch(API + "/threads/" + state.current + "/messages/stream", {
      method: "POST", headers, body: JSON.stringify(Object.assign({ content: text }, samplingPayload())), signal: state.abortCtrl.signal,
    });
    if (!r.ok) throw new Error((await r.text()) || "HTTP " + r.status);
    let reasoningText = "";
    let reasonBox = null;
    let metrics = null;
    await readSSE(r, (ev) => {
      if (ev.type === "token") {
        acc += ev.text;
        asstBody.textContent = acc;
        box.scrollTop = box.scrollHeight;
      } else if (ev.type === "reasoning") {
        // P1 A2: live-блок размышления — DSH UI контракт: .reasoning > .reasoning-head +
        // .reasoning-body (свёрнут по умолчанию, клик по head раскрывает; счётчик токенов в head)
        reasoningText += ev.text;
        if (!reasonBox) {
          reasonBox = makeReasoningBlock("💭 Обдумывает…", "");
          asstEl.insertBefore(reasonBox, asstBody);
        }
        const rBody = reasonBox.querySelector(".reasoning-body");
        const rHead = reasonBox.querySelector(".reasoning-head");
        rBody.textContent = reasoningText;
        rHead.textContent = "💭 Обдумывает… ~" + Math.max(1, Math.round(reasoningText.length / 4)) + " токенов";
        if (reasonBox.classList.contains("open")) rBody.style.maxHeight = rBody.scrollHeight + "px"; // контент вырос, пока раскрыт
        box.scrollTop = box.scrollHeight;
      } else if (ev.type === "done") {
        metrics = ev.metrics || null;
      } else if (ev.type === "error") {
        throw new Error(ev.detail);
      }
    });
    // финальная перерисовка с markdown + подсветкой кода
    asstEl.classList.remove("stream-cursor");
    renderMarkdown(asstBody, acc);
    if (reasonBox) {
      const rHead = reasonBox.querySelector(".reasoning-head");
      if (rHead) rHead.textContent = "💭 Размышление (~" + Math.max(1, Math.round(reasoningText.length / 4)) + " токенов)";
      // свёрнут по умолчанию — стартовое состояние wireDisclosure, действий не нужно
    }
    if (metrics) {
      // P1 A2: честные метрики из done-события (модель/токены/tok·s/секунды)
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = metrics.model + " · " + metrics.tokens + " токенов · " + metrics.tok_per_s + " tok/s · " + metrics.seconds + " с" + (metrics.thinking ? " · thinking" : "");
      asstEl.appendChild(meta);
    }
    if (!acc && reasoningText) {
      // Честный крайний случай (live E2E 27.12): при thinking ON весь max_tokens
      // может уйти в размышление — ответ пуст. Говорим об этом прямо (budget — P2).
      const note = document.createElement("div");
      note.className = "sp-hint";
      note.textContent = "Ответ не сформирован: бюджет ушёл в размышление. Увеличьте max_tokens или выключите thinking.";
      asstEl.appendChild(note);
    }
    setStatus("");
  } catch (e) {
    if (e.name === "AbortError") {
      asstEl.classList.remove("stream-cursor");
      if (acc) renderMarkdown(asstBody, acc + "\n\n*(остановлено)*");
      setStatus("генерация остановлена");
    } else {
      asstEl.remove();
      const errEl = document.createElement("div");
      errEl.className = "msg error-msg";
      errEl.textContent = "Ошибка: " + e.message;
      box.appendChild(errEl);
      setStatus("");
    }
  } finally {
    state.streaming = false;
    state.abortCtrl = null;
    $("#btn-send").classList.remove("hidden");
    $("#btn-stop").classList.add("hidden");
    // синхронизация с сервером (версии/токены — источник истины сервер)
    try {
      const msgs = await api("/threads/" + state.current + "/messages");
      renderMessages(msgs);
    } catch (e) { /* не критично: оптимистичный рендер уже на экране */ }
    loadThreadSummary(); // P2 V3: за этот обмен тред мог быть сжат — обновить индикатор
  }
}

async function regenerate(lastAssistant) {
  // P0-механика перегенерации: повторяем предыдущее пользовательское сообщение
  // (новая версия в треде; история не теряется). Полноценные ветки ответов — P1+.
  const box = $("#messages");
  const userMsgs = [...box.querySelectorAll(".msg.msg-user")];
  const prevUser = userMsgs[userMsgs.length - 2]; // предпоследнее: последнее уже было
  const text = prevUser ? (prevUser.querySelector(".bubble-user") || prevUser).textContent : null;
  if (!text) { setStatus("Нечего перегенерировать"); return; }
  lastAssistant.closest(".msg").remove();
  await sendMessage(text, true);
}

$("#btn-send").addEventListener("click", () => submitInput());
$("#input").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); submitInput(); }
});
$("#input").addEventListener("input", (ev) => {
  ev.target.style.height = "auto";
  ev.target.style.height = Math.min(ev.target.scrollHeight, 160) + "px";
});

function submitInput() {
  const text = $("#input").value.trim();
  if (!text || state.streaming) return; // A4: пустой ввод и двойной клик заблокированы
  $("#input").value = "";
  $("#input").style.height = "auto";
  // Rui Desktop (Этап 4): в local-mode отправка через демон (POST /api/chat/send + SSE)
  if (LOCAL.active) { daemonSend(text).catch((e) => setStatus("Ошибка отправки: " + e.message)); return; }
  if (!navigator.onLine) {
    state.outbox.push({ thread: state.current, text, ts: Date.now() });
    localStorage.setItem("aihub_outbox", JSON.stringify(state.outbox));
    $("#offline-banner").classList.remove("hidden");
    setStatus("Офлайн: сообщение в очереди (" + state.outbox.length + ")");
    const box = $("#messages");
    const el = document.createElement("div");
    el.className = "msg msg-user";
    const qb = document.createElement("div");
    qb.className = "bubble-user";
    qb.textContent = text + " (в очереди)";
    el.appendChild(qb);
    box.appendChild(el);
    return;
  }
  sendMessage(text, true).catch((e) => setStatus("Ошибка отправки: " + e.message));
}

$("#btn-stop").addEventListener("click", () => {
  // Rui Desktop (Этап 4): в local-mode стоп — POST /api/stop + закрытие SSE
  if (LOCAL.active) { daemonStop(); return; }
  if (state.abortCtrl) state.abortCtrl.abort();
});
/* #btn-menu (шторка на мобилке) — обработчик в секции «DSH UI» выше: setSidebarOpen + backdrop. */

/* ---------- offline-outbox ---------- */
async function flushOutbox() {
  if (!state.outbox.length || !navigator.onLine) return;
  $("#offline-banner").classList.add("hidden");
  const queue = state.outbox.slice();
  state.outbox = [];
  localStorage.setItem("aihub_outbox", "[]");
  for (const item of queue) {
    try {
      state.current = item.thread;
      await sendMessage(item.text, false); // non-stream: короче и надёжнее при восстановлении
    } catch (e) {
      state.outbox.unshift(item); // не теряем: возвращаем в голову очереди и стоп
      break;
    }
  }
  localStorage.setItem("aihub_outbox", JSON.stringify(state.outbox));
  if (state.outbox.length) $("#offline-banner").classList.remove("hidden");
  setStatus("");
}
window.addEventListener("online", flushOutbox);
window.addEventListener("offline", () => $("#offline-banner").classList.remove("hidden"));

/* ---------- экспорт ---------- */
async function exportThread(format) {
  if (!state.current) return;
  try {
    const headers = {};
    if (state.token) headers["Authorization"] = "Bearer " + state.token;
    const r = await fetch(API + "/threads/" + state.current + "/export?format=" + format, { headers });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const blob = await r.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "thread-" + state.current + "." + format;
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) { setStatus("Экспорт: " + e.message); }
}
$("#btn-export-md").addEventListener("click", () => exportThread("md"));
$("#btn-export-json").addEventListener("click", () => exportThread("json"));

/* ---------- P2 M1: память — кросс-чатовые факты о пользователе (CRUD /hub/memory) ---------- */
/* Модал «Память»: список карточек (kind-бейдж, текст, дата), форма добавления
 * (select kind + textarea + кнопка, disabled от двойного клика), inline-редактирование
 * (✏️ → textarea → сохранить), удаление с confirm, честные пустое состояние и ошибки.
 * Индикатор «🧠 N» в шапке чата — клик открывает модал; счётчик обновляется после правок. */
const MEM_KIND_LABELS = { fact: "факт", preference: "предпочтение", note: "заметка" };

function memError(text) {
  const el = $("#mem-error");
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
}

async function refreshMemoryBadge() {
  const badge = $("#btn-memory-badge");
  try {
    const data = await api("/memory?limit=1");
    $("#memory-count").textContent = String(data.total);
    badge.classList.remove("hidden");
  } catch (e) {
    badge.classList.add("hidden"); // индикатор некритичен: не роняем чат (401 уже обработан в api())
  }
}

async function loadMemories() {
  memError("");
  const list = $("#mem-list");
  list.innerHTML = '<div class="sp-hint">Загрузка…</div>';
  try {
    const data = await api("/memory?limit=200");
    const items = data.items || [];
    $("#mem-empty").classList.toggle("hidden", items.length > 0);
    list.innerHTML = "";
    for (const m of items) list.appendChild(memCard(m));
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    list.innerHTML = "";
    memError("Память: " + errDetail(e));
  }
}

function memCard(m) {
  const div = document.createElement("div");
  div.className = "mem-card-item";
  const head = document.createElement("div");
  head.className = "mem-card-head";
  const badge = document.createElement("span");
  badge.className = "mem-kind mem-kind-" + m.kind;
  badge.textContent = MEM_KIND_LABELS[m.kind] || m.kind;
  const date = document.createElement("span");
  date.className = "mem-date";
  date.textContent = fmtTs(m.updated_ts);
  const actions = document.createElement("span");
  actions.className = "mem-actions";
  const editBtn = document.createElement("button");
  editBtn.type = "button"; editBtn.className = "mem-edit"; editBtn.textContent = "✏️"; editBtn.title = "Редактировать";
  const delBtn = document.createElement("button");
  delBtn.type = "button"; delBtn.className = "mem-del"; delBtn.textContent = "🗑"; delBtn.title = "Удалить";
  actions.appendChild(editBtn); actions.appendChild(delBtn);
  head.appendChild(badge); head.appendChild(date); head.appendChild(actions);
  const body = document.createElement("div");
  body.className = "mem-text";
  body.textContent = m.text;
  div.appendChild(head); div.appendChild(body);

  editBtn.addEventListener("click", () => startMemEdit(div, m, body));
  delBtn.addEventListener("click", async () => {
    if (!confirm("Удалить запись памяти?")) return;
    delBtn.disabled = true; // от двойного клика
    try {
      await api("/memory/" + m.id, { method: "DELETE" });
      await loadMemories();
      await refreshMemoryBadge();
    } catch (e) {
      if (String(e.message).includes("unauthorized")) return;
      memError("Удаление: " + errDetail(e));
      delBtn.disabled = false;
    }
  });
  return div;
}

function startMemEdit(div, m, body) {
  if (div.querySelector(".mem-edit-form")) return; // уже в режиме правки — от двойного клика
  const kindSel = document.createElement("select");
  for (const k of ["fact", "preference", "note"]) {
    const opt = document.createElement("option");
    opt.value = k; opt.textContent = MEM_KIND_LABELS[k];
    if (k === m.kind) opt.selected = true;
    kindSel.appendChild(opt);
  }
  const ta = document.createElement("textarea");
  ta.rows = 2; ta.maxLength = 2000; ta.value = m.text;
  const saveBtn = document.createElement("button");
  saveBtn.type = "button"; saveBtn.textContent = "Сохранить";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button"; cancelBtn.className = "secondary"; cancelBtn.textContent = "Отмена";
  const row = document.createElement("div");
  row.className = "am-row";
  row.appendChild(saveBtn); row.appendChild(cancelBtn);
  const form = document.createElement("div");
  form.className = "mem-edit-form";
  form.appendChild(kindSel); form.appendChild(ta); form.appendChild(row);
  body.style.display = "none";
  div.appendChild(form);
  cancelBtn.addEventListener("click", () => { form.remove(); body.style.display = ""; });
  saveBtn.addEventListener("click", async () => {
    const text = ta.value.trim();
    if (!text) { memError("Текст памяти не может быть пустым"); return; }
    saveBtn.disabled = true; saveBtn.textContent = "Сохранение…"; // от двойного клика
    memError("");
    try {
      await api("/memory/" + m.id, { method: "PATCH", body: JSON.stringify({ kind: kindSel.value, text }) });
      await loadMemories();
      await refreshMemoryBadge();
    } catch (e) {
      if (String(e.message).includes("unauthorized")) return;
      memError("Сохранение: " + errDetail(e));
      saveBtn.disabled = false; saveBtn.textContent = "Сохранить";
    }
  });
}

$("#mem-add").addEventListener("click", async () => {
  const btn = $("#mem-add");
  const text = $("#mem-text").value.trim();
  if (!text) { memError("Текст памяти не может быть пустым"); return; }
  if (text.length > 2000) { memError("Текст памяти длиннее 2000 символов"); return; }
  btn.disabled = true; // от двойного клика
  memError("");
  try {
    await api("/memory", { method: "POST", body: JSON.stringify({ kind: $("#mem-kind").value, text }) });
    $("#mem-text").value = "";
    await loadMemories();
    await refreshMemoryBadge();
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    memError("Добавление: " + errDetail(e));
  } finally {
    btn.disabled = false;
  }
});

function openMemoryModal() {
  $("#memory-modal").classList.remove("hidden");
  loadMemories();
}
$("#btn-memory").addEventListener("click", openMemoryModal);
$("#btn-memory-badge").addEventListener("click", openMemoryModal);
$("#mem-close").addEventListener("click", () => $("#memory-modal").classList.add("hidden"));

/* ---------- P2 M2: затраты — учёт запросов и ₽ (GET /hub/usage) ---------- */
/* Модал «Затраты»: переключатель месяц/день, сводка крупно (запросы, токены, ₽ или
 * «цены не заданы»), таблица по дням, пустое состояние, честные ошибки. */
let usPeriod = "month";

function usError(text) {
  const el = $("#us-error");
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
}

function usDateDefault() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  if (usPeriod === "month") return d.getFullYear() + "-" + mm;
  return d.getFullYear() + "-" + mm + "-" + String(d.getDate()).padStart(2, "0");
}

function fmtRubles(v) {
  if (v === null || v === undefined) return "—";
  return Number(v).toFixed(2).replace(".", ",");
}

async function loadUsage() {
  usError("");
  const date = $("#us-date").value;
  const btn = $("#us-refresh");
  btn.disabled = true; btn.textContent = "Обновление…"; // от двойного клика
  try {
    const data = await api("/usage?period=" + usPeriod + (date ? "&date=" + encodeURIComponent(date) : ""));
    const t = data.totals || {};
    const pr = data.prices || {};
    const hasPrices = pr.per_1k_prompt_rub !== null && pr.per_1k_completion_rub !== null;
    $("#us-totals").classList.remove("hidden");
    $("#us-requests").textContent = String(t.requests || 0);
    $("#us-tokens").textContent = String((t.prompt_tokens || 0) + (t.completion_tokens || 0));
    $("#us-rubles").textContent = hasPrices ? fmtRubles(t.rubles) : "—";
    $("#us-prices-hint").classList.toggle("hidden", hasPrices);
    const days = data.by_day || [];
    $("#us-empty").classList.toggle("hidden", days.length > 0);
    $("#us-table-wrap").classList.toggle("hidden", !days.length);
    const tb = $("#us-table-body");
    tb.innerHTML = "";
    for (const d of days) {
      const tr = document.createElement("tr");
      const cells = [
        d.date,
        String(d.requests || 0),
        String((d.prompt_tokens || 0) + (d.completion_tokens || 0)),
        hasPrices ? fmtRubles(d.rubles) : "—",
      ];
      for (const text of cells) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.appendChild(td);
      }
      tb.appendChild(tr);
    }
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    usError("Затраты: " + errDetail(e));
  } finally {
    btn.disabled = false; btn.textContent = "Обновить";
  }
}

function usSetPeriod(p) {
  usPeriod = p;
  $("#us-period-month").classList.toggle("active", p === "month");
  $("#us-period-day").classList.toggle("active", p === "day");
  const inp = $("#us-date");
  inp.type = p === "month" ? "month" : "date";
  inp.value = usDateDefault();
  loadUsage();
}

function openUsageModal() {
  $("#usage-modal").classList.remove("hidden");
  $("#us-date").value = usDateDefault();
  loadUsage();
}
$("#btn-usage").addEventListener("click", openUsageModal);
$("#us-close").addEventListener("click", () => $("#usage-modal").classList.add("hidden"));
$("#us-period-month").addEventListener("click", () => usSetPeriod("month"));
$("#us-period-day").addEventListener("click", () => usSetPeriod("day"));
$("#us-refresh").addEventListener("click", loadUsage);
$("#us-date").addEventListener("change", loadUsage);

/* ---------- P2 G5: голоса — реестр плагинов, бейджи, consent-flow, manifest ---------- */
/* Модал «Голоса»: список голосов (встроенные + персоны + плагины) с license-бейджами и
 * provenance-бейджем «синтезировано», статус регистрации плагина (ок / отклонён + причина),
 * consent-форма (select consent_type + textarea + чекбокс + кнопка, disabled от двойного
 * клика), инструкция установки плагина (модели кладёт пользователь сам по SSH; manifest —
 * через UI как base64-json), пустое состояние и честные ошибки. Мобильная вёрстка — в styles.css. */
let vcVoices = null; // кэш voice_id → запись реестра (для provenance-бейджей tts-button)

const VC_CONSENT_LABELS = {
  own_voice: "собственный голос",
  consented_third_party: "чужой голос с согласия",
  public_domain_dataset: "открытый датасет",
  synthetic_persona: "синтетическая персона",
};

function vcError(text) {
  const el = $("#vc-error");
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
}

function vcManifestMsg(text, isError) {
  const el = $("#vc-manifest-msg");
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
  el.classList.toggle("error", !!isError);
}

/* Тихая загрузка реестра при входе — только для provenance-бейджей (без rescan, без ошибок). */
async function loadVoicesBadgeCache() {
  try {
    const data = await api("/voice/registry");
    vcVoices = {};
    for (const e of [].concat(data.builtins || [], data.personas || [], data.plugins || [])) {
      vcVoices[e.voice_id] = e;
    }
  } catch (e) { /* бейджи некритичны: не роняем чат (401 уже обработан в api()) */ }
}

function vcBadge(text, cls, title) {
  const b = document.createElement("span");
  b.className = "vc-badge " + (cls || "");
  b.textContent = text;
  if (title) b.title = title;
  return b;
}

function vcCard(e, kind) {
  const div = document.createElement("div");
  div.className = "vc-item";
  const head = document.createElement("div");
  head.className = "vc-item-head";
  const name = document.createElement("span");
  name.className = "vc-name";
  name.textContent = e.name + (kind === "persona" ? " (персона)" : "");
  const badges = document.createElement("span");
  badges.className = "vc-badges";
  badges.appendChild(vcBadge(e.license || "—", "", "license: " + (e.license || "—")));
  badges.appendChild(vcBadge("синтезировано", "vc-badge-synth", "provenance: " + (e.provenance || "")));
  head.appendChild(name); head.appendChild(badges);
  const sub = document.createElement("div");
  sub.className = "vc-sub";
  const consentTxt = e.consent_type ? (VC_CONSENT_LABELS[e.consent_type] || e.consent_type) : "";
  let status = "";
  if (kind === "plugin") {
    status = "плагин зарегистрирован";
  } else if (kind === "builtin") {
    status = e.installed ? "встроенный · на диске" : "встроенный · НЕ установлен на диске";
  } else {
    status = "синтетическая персона · голос " + (e.voice || "—");
  }
  sub.textContent = e.voice_id + " · " + status + (consentTxt ? " · согласие: " + consentTxt : "");
  const prov = document.createElement("div");
  prov.className = "vc-prov";
  prov.textContent = e.provenance || "";
  div.appendChild(head); div.appendChild(sub); div.appendChild(prov);

  if (e.consent_required) {
    const row = document.createElement("div");
    row.className = "vc-item-row";
    if (e.consent_recorded) {
      const ok = document.createElement("span");
      ok.className = "vc-ok";
      ok.textContent = "согласие записано ✓";
      row.appendChild(ok);
    } else {
      const warn = document.createElement("span");
      warn.className = "vc-warn";
      warn.textContent = "нужно согласие — без него озвучка заблокирована (403)";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "vc-consent-open";
      btn.textContent = "Записать согласие";
      btn.addEventListener("click", () => openVcConsent(e));
      row.appendChild(warn); row.appendChild(btn);
    }
    div.appendChild(row);
  }
  return div;
}

function vcRejectedCard(r) {
  const div = document.createElement("div");
  div.className = "vc-item vc-item-rejected";
  const head = document.createElement("div");
  head.className = "vc-item-head";
  const name = document.createElement("span");
  name.className = "vc-name";
  name.textContent = r.voice_id || "(без имени)";
  const badge = vcBadge("отклонён", "vc-badge-rejected", "плагин не зарегистрирован");
  head.appendChild(name); head.appendChild(badge);
  const reason = document.createElement("div");
  reason.className = "vc-prov vc-reject-reason";
  reason.textContent = "причина: " + (r.reason || "неизвестна");
  div.appendChild(head); div.appendChild(reason);
  return div;
}

async function loadVoices(rescan) {
  vcError("");
  const btn = $("#vc-refresh");
  btn.disabled = true; btn.textContent = "Обновление…"; // от двойного клика
  try {
    const data = await api("/voice/registry" + (rescan ? "?rescan=1" : ""));
    vcVoices = {};
    for (const e of [].concat(data.builtins || [], data.personas || [], data.plugins || [])) {
      vcVoices[e.voice_id] = e;
    }
    $("#vc-catalog").textContent = "каталог: " + (data.catalog_dir || "—");
    const list = $("#vc-list");
    list.innerHTML = "";
    for (const e of data.builtins || []) list.appendChild(vcCard(e, "builtin"));
    for (const e of data.personas || []) list.appendChild(vcCard(e, "persona"));
    for (const e of data.plugins || []) list.appendChild(vcCard(e, "plugin"));
    for (const r of data.rejected || []) list.appendChild(vcRejectedCard(r));
    const total = (data.builtins || []).length + (data.personas || []).length + (data.plugins || []).length;
    $("#vc-empty").classList.toggle("hidden", total > 0);
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    vcError("Голоса: " + errDetail(e));
  } finally {
    btn.disabled = false; btn.textContent = "Обновить";
  }
}

/* consent-форма: select consent_type + textarea + чекбокс + кнопка (disabled от двойного клика). */
let vcConsentVoice = null;

function vcConsentMsg(text) {
  const el = $("#vc-consent-msg");
  el.textContent = text || "";
  el.classList.toggle("hidden", !text);
}

function openVcConsent(e) {
  vcConsentVoice = e;
  $("#vc-consent-voice").textContent = e.voice_id;
  $("#vc-consent-type").value = e.consent_type || "own_voice";
  $("#vc-consent-text").value = "";
  $("#vc-consent-check").checked = false;
  vcConsentMsg("");
  $("#vc-consent").classList.remove("hidden");
  $("#vc-consent-text").focus();
}

function closeVcConsent() {
  vcConsentVoice = null;
  $("#vc-consent").classList.add("hidden");
}

$("#vc-consent-cancel").addEventListener("click", closeVcConsent);

$("#vc-consent-submit").addEventListener("click", async () => {
  if (!vcConsentVoice) return;
  const btn = $("#vc-consent-submit");
  const consentType = $("#vc-consent-type").value;
  const consentText = $("#vc-consent-text").value.trim();
  const checked = $("#vc-consent-check").checked;
  vcConsentMsg("");
  // Честная валидация до отправки (сервер повторит): чекбокс + текст ≥20 симв. для своих голосов.
  if (!checked) { vcConsentMsg("Нужно подтвердить права / согласие — поставьте чекбокс"); return; }
  if ((consentType === "own_voice" || consentType === "consented_third_party") && consentText.length < 20) {
    vcConsentMsg("Для " + consentType + " нужен текст согласия не короче 20 символов");
    return;
  }
  btn.disabled = true; btn.textContent = "Запись…"; // от двойного клика
  try {
    const r = await api("/voice/consent", {
      method: "POST",
      body: JSON.stringify({ voice_id: vcConsentVoice.voice_id, consent_type: consentType, consent_text: consentText }),
    });
    closeVcConsent();
    await loadVoices(false);
    setStatus("Согласие записано: " + fmtTs(r.created_ts));
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    vcConsentMsg("Запись согласия: " + errDetail(e));
  } finally {
    btn.disabled = false; btn.textContent = "Записать согласие";
  }
});

/* Загрузка manifest через UI: base64-json (multipart в .venv нет). Файлы моделей НЕ грузятся. */
$("#vc-manifest-upload").addEventListener("click", async () => {
  const btn = $("#vc-manifest-upload");
  const file = $("#vc-manifest-file").files[0];
  vcManifestMsg("");
  if (!file) { vcManifestMsg("Выберите файл voice-plugin.json", true); return; }
  btn.disabled = true; btn.textContent = "Загрузка…"; // от двойного клика
  try {
    const b64 = await blobToBase64(file);
    const r = await api("/voice/plugins/manifest", { method: "POST", body: JSON.stringify({ manifest_b64: b64 }) });
    if (r.registered) {
      vcManifestMsg("Плагин «" + r.voice_id + "» зарегистрирован ✓", false);
    } else {
      vcManifestMsg("Manifest сохранён, но плагин НЕ зарегистрирован: " + (r.reason || "—"), true);
    }
    await loadVoices(false);
  } catch (e) {
    if (String(e.message).includes("unauthorized")) return;
    vcManifestMsg("Загрузка manifest: " + errDetail(e), true);
  } finally {
    btn.disabled = false; btn.textContent = "Загрузить manifest";
  }
});

function openVoicesModal() {
  $("#voices-modal").classList.remove("hidden");
  closeVcConsent();
  vcManifestMsg("");
  loadVoices(true); // rescan: модели/manifest могли выложить по SSH
}
$("#btn-voices").addEventListener("click", openVoicesModal);
$("#vc-close").addEventListener("click", () => $("#voices-modal").classList.add("hidden"));
$("#vc-refresh").addEventListener("click", () => loadVoices(true));

/* ---------- PWA ---------- */
/* Rui Desktop (Этап 4): регистрация Service Worker УДАЛЕНА — sw.js локальному окну
 * не нужен (grep-контроль: в app.js нет ссылок на sw.js). Вызов boot() перенесён
 * в самый конец файла — после объявления секции LOCAL MODE (const в TDZ). */

/* ---------- Этап 1: автосбор ошибок (web → /hub/telemetry/error) ----------
 * Глобальные перехватчики error/unhandledrejection: очищенный репорт на хаб
 * (source=web, component=ui), rate-limit 10/мин, уважение к тумблеру в localStorage.
 * UX: ненавязчивый тост с кодом ERR-XXXX и кнопкой «Перезагрузить» вместо молчаливого зависания.
 * Санитизация зеркалит CLI (src/telemetry.js): ключи sk-… и пути C:\Users\<Имя>\ вырезаются. */
const TELE_OPT_KEY = "aihub_telemetry_enabled";
const TELE_CLIENT_KEY = "aihub_telemetry_client_id";
const teleCrumbs = [];
const teleRate = [];
function telemetryEnabled() { return localStorage.getItem(TELE_OPT_KEY) !== "0"; }
function telemetryClientId() {
  let id = localStorage.getItem(TELE_CLIENT_KEY);
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + "." + Math.random().toString(16).slice(2)).replace(/-/g, "");
    localStorage.setItem(TELE_CLIENT_KEY, id);
  }
  return id.slice(0, 32);
}
function teleCrumb(name) { teleCrumbs.push(name); if (teleCrumbs.length > 15) teleCrumbs.shift(); }
function teleRateOk() {
  const now = Date.now();
  while (teleRate.length && now - teleRate[0] > 60000) teleRate.shift();
  if (teleRate.length >= 10) return false;
  teleRate.push(now);
  return true;
}
function teleSanitize(s) {
  return String(s || "")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/C:[\\/]Users[\\/][^\\/\s"']+/gi, "C:\\Users\\<USER>");
}
function teleErrorId() { return "ERR-" + Math.random().toString(16).slice(2, 8).toUpperCase(); }
async function sendWebError(err, errorId) {
  if (!telemetryEnabled()) return;
  if (!teleRateOk()) return;
  const e = err instanceof Error ? err : new Error(String((err && err.message) || err || "unknown"));
  const payload = {
    error_id: errorId,
    client_id: telemetryClientId(),
    source: "web",
    component: "ui",
    app_version: "web",
    os: navigator.platform || "",
    error_type: teleSanitize(e.name || "Error").slice(0, 128),
    message: teleSanitize(e.message || "").slice(0, 500),
    stack: teleSanitize(e.stack || "").slice(0, 4000),
    breadcrumbs: teleCrumbs.slice(-15),
  };
  try {
    // Rui Desktop (Этап 4): в local-mode телеметрия — через reverse-proxy демона
    // (dfetch: LOCAL.url + /hub/telemetry/error + Bearer демона). URL относительный
    // к origin демона, не абсолютный на ai-hub.
    if (LOCAL.active) await dfetch("/hub/telemetry/error", { method: "POST", body: JSON.stringify(payload) });
    else await api("/hub/telemetry/error", { method: "POST", body: JSON.stringify(payload) });
  } catch (e) { /* fail-open: телеметрия не роняет UI */ }
}
function showErrorToast(errorId) {
  let el = document.getElementById("err-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "err-toast";
    el.style.cssText = "position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:9999;display:flex;gap:10px;align-items:center;background:#2b2f36;color:#f2f4f8;border:1px solid #4a5160;border-radius:10px;padding:10px 14px;font:13px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35);max-width:92vw";
    const span = document.createElement("span");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Перезагрузить";
    btn.style.cssText = "background:#3d7bfd;color:#fff;border:0;border-radius:6px;padding:6px 12px;cursor:pointer;font:13px system-ui,sans-serif";
    btn.addEventListener("click", () => location.reload());
    el.appendChild(span);
    el.appendChild(btn);
    document.body.appendChild(el);
    el._span = span;
  }
  el._span.textContent = "Произошла ошибка. Отчёт " + errorId + " отправлен разработчику";
  el.style.display = "flex";
}
function syncTelemetryToggle() {
  const cb = document.getElementById("telemetry-toggle");
  if (cb) cb.checked = telemetryEnabled();
}
window.addEventListener("error", (ev) => {
  const id = teleErrorId();
  teleCrumb("window.error");
  sendWebError(ev.error || new Error(ev.message || "window error"), id);
  showErrorToast(id);
});
window.addEventListener("unhandledrejection", (ev) => {
  const id = teleErrorId();
  teleCrumb("unhandledrejection");
  sendWebError(ev.reason, id);
  showErrorToast(id);
});
document.addEventListener("DOMContentLoaded", () => {
  teleCrumb("page:load");
  syncTelemetryToggle();
  const cb = document.getElementById("telemetry-toggle");
  if (cb) cb.addEventListener("change", () => localStorage.setItem(TELE_OPT_KEY, cb.checked ? "1" : "0"));
});

/* ---------- P4: плашка обновлений (GET /hub/harness/update → #update-plate в сайдбаре) ----------
 * Тихо при загрузке (вызывается из boot()): если на хабе релиз харнесса новее WEB_VERSION —
 * ненавязчивая плашка «Доступна vX.Y.Z» + раскрывающийся changelog (details/summary) +
 * «Скопировать команду» (rui-harness update) и кнопка скачивания. Скачивание — fetch'ем
 * под Bearer (обычная <a> получила бы 401: ручка /hub/harness/download под авторизацией).
 * Сервер недоступен / нет релизов / версия не новее — плашка остаётся скрытой, без console-шума.
 * Контракт сервера (app/update_router.py): {available, version, min_version, released_at,
 * changelog: [...], artifacts: {portable: {filename, sha256, size, url}}}. */
function parseSemver(v) {
  const m = String(v || "").trim().replace(/^v/i, "").split(/[.+-]/);
  return [parseInt(m[0], 10) || 0, parseInt(m[1], 10) || 0, parseInt(m[2], 10) || 0];
}
function semverGt(a, b) { // a строго больше b?
  const pa = parseSemver(a), pb = parseSemver(b);
  for (let i = 0; i < 3; i++) { if (pa[i] !== pb[i]) return pa[i] > pb[i]; }
  return false;
}
function upFallbackCopy(text, done) {
  // http (не secure context): navigator.clipboard недоступен — textarea + execCommand.
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    done(!!ok);
  } catch (e) { done(false); }
}
function upMsg(plate, text) {
  let el = plate.querySelector(".up-msg");
  if (!el) { el = document.createElement("div"); el.className = "up-msg"; plate.appendChild(el); }
  el.textContent = text;
}
async function checkForUpdate() {
  const plate = document.getElementById("update-plate");
  // Rui Desktop (Этап 4): в local-mode плашка работает через reverse-proxy демона
  // (LOCAL.url + /hub/harness/update, Bearer демона); в хаб-режиме — как раньше.
  const tok = LOCAL.active ? LOCAL.token : state.token;
  if (!plate || !tok) return;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000); // таймаут 3 с — тихо
    let r;
    try {
      const url = LOCAL.active ? LOCAL.url + "/hub/harness/update" : API + "/harness/update";
      r = await fetch(url, { headers: { Authorization: "Bearer " + tok }, signal: ctrl.signal });
    } finally { clearTimeout(timer); }
    if (!r.ok) return; // 401/404/5xx — ручка ещё не развёрнута или нет доступа: плашка скрыта
    const rel = await r.json();
    if (!rel || rel.available !== true) return; // релизов ещё нет — нормальное состояние
    if (!semverGt(rel.version, WEB_VERSION)) return; // не новее веб-версии
    renderUpdatePlate(plate, rel);
  } catch (e) { /* сеть/таймаут/битый JSON — молча, без telemetry-шума */ }
}
function renderUpdatePlate(plate, rel) {
  plate.innerHTML = "";
  const title = document.createElement("div");
  title.className = "up-title";
  title.textContent = "🔄 Доступна v" + rel.version;
  plate.appendChild(title);
  const lines = Array.isArray(rel.changelog) ? rel.changelog : [];
  if (lines.length) {
    const det = document.createElement("details");
    det.className = "up-changelog";
    const sum = document.createElement("summary");
    sum.textContent = "Что нового";
    det.appendChild(sum);
    const ul = document.createElement("ul");
    for (const line of lines) {
      const li = document.createElement("li");
      li.textContent = String(line); // textContent — анти-XSS для данных с сервера
      ul.appendChild(li);
    }
    det.appendChild(ul);
    plate.appendChild(det);
  }
  const actions = document.createElement("div");
  actions.className = "up-actions";
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = "Скопировать команду";
  copyBtn.title = "Скопирует: rui-harness update";
  copyBtn.addEventListener("click", () => {
    const text = "rui-harness update";
    const done = (ok) => {
      copyBtn.textContent = ok ? "Скопировано" : "Не скопировалось";
      setTimeout(() => { copyBtn.textContent = "Скопировать команду"; }, 2000);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => done(true), () => upFallbackCopy(text, done));
    } else upFallbackCopy(text, done);
  });
  const dlBtn = document.createElement("button");
  dlBtn.type = "button";
  dlBtn.textContent = "Скачать";
  const portable = rel.artifacts && rel.artifacts.portable;
  dlBtn.title = portable && portable.filename ? portable.filename : "Скачать архив релиза";
  dlBtn.addEventListener("click", async () => {
    if (!portable || !portable.url) { upMsg(plate, "В релизе нет архива"); return; }
    dlBtn.disabled = true;
    upMsg(plate, "Скачиваю…");
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 300000); // архив может быть крупным
        let r;
        try {
          // Rui Desktop (Этап 4): в local-mode URL артефакта — через прокси демона
          // (localHubUrl переносит путь /hub/… на origin демона), Bearer — демона.
          const tok = LOCAL.active ? LOCAL.token : state.token;
          r = await fetch(localHubUrl(portable.url), { headers: { Authorization: "Bearer " + tok }, signal: ctrl.signal });
        } finally { clearTimeout(timer); }
      if (!r.ok) throw new Error("HTTP " + r.status);
      const blob = await r.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = portable.filename || "rui-harness.zip";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
      upMsg(plate, "Скачано: " + (portable.filename || "архив"));
    } catch (e) {
      upMsg(plate, "Не удалось скачать — выполни rui-harness update на ПК");
    } finally { dlBtn.disabled = false; }
  });
  actions.appendChild(copyBtn);
  actions.appendChild(dlBtn);
  plate.appendChild(actions);
  plate.classList.remove("hidden");
}

/* ============================================================================
 * Rui Desktop — LOCAL MODE (локальный демон, Этап 4 SA3)
 * ============================================================================
 * Окно работает в двух режимах:
 * 1) Хаб-режим (как раньше): токен в localStorage, API = /hub (сервер ai-hub).
 * 2) Local-mode (Rui Desktop): API даёт локальный демон.
 *    - Определение при старте: window.__TAURI__.core.invoke('get_daemon_info')
 *      → { url, token }; фолбэк для теста в браузере: параметры ?daemon=<url>
 *      &token=<token> в location.search; если ничего — ошибка на экране.
 *    - Экран авторизации (auth-form) ПРОПУСКАЕТСЯ: сразу показываем приложение;
 *      блок авторизации в HTML остаётся, но в local-mode не показывается.
 *    - Все запросы к /api/* и /hub/* — через dfetch() с Bearer-токеном демона;
 *      SSE — EventSource с ?token= (EventSource не умеет заголовки).
 *    - /hub/* (телеметрия, апдейты) — reverse-proxy демона на тот же origin.
 *
 * Контракт демона (Этап 4, субагент демона; интегрируемся строго по нему):
 *    GET  /api/status → { version, workspace, mode, mcp: {name:'ok'|'error'|'down'},
 *                        eyes: {screen_capture, screen_ocr}, index }
 *    POST /api/workspace { path, reindex?: boolean }
 *    POST /api/mode { mode: 'plan'|'build' }
 *    POST /api/chat/send { sessionId?, text } → { sessionId }
 *    GET  /api/chat/stream?sessionId=...&token=... → SSE, события data: {kind,...}:
 *         delta, reasoning, tool_start, tool_done, tool_error,
 *         approval_required ({approvalId, name, argsBrief}), budget, done, error
 *    POST /api/approve { approvalId, allow: true|false }
 *    POST /api/stop
 * ========================================================================== */
const LOCAL = {
  active: false,
  url: "",           // базовый URL демона (http://127.0.0.1:<port>), без «/» на конце
  token: "",         // Bearer-токен демона
  sessionId: null,   // текущая сессия демона (из POST /api/chat/send)
  es: null,          // активный EventSource стрима
  mode: "plan",      // текущий режим агента (дефолт при загрузке — из /api/status)
  workspace: "",     // текущая папка проекта (из /api/status workspace)
  statusTimer: null, // интервал обновления /api/status
  curAsst: null,     // текущий стримящийся ответ: { el, body, acc }
  settings: null,    // Этап 5: кеш GET /api/settings {providers, activeProvider, activeModel, hubUrl}
  noKeyShown: false, // Этап 5: карточка «Модель не настроена» — один раз за сессию до успеха
  mcpRechecks: 0,    // bootfix: тихие перепроверки /api/status, пока MCP в 'starting' (≤3)
};

/* Определение демона: Tauri → invoke('get_daemon_info'); иначе ?daemon=&token=.
 * bootfix: get_daemon_info всегда возвращает {ready, starting, error, url, token, pid}:
 * - {url, token} — демон готов;
 * - {starting: true} — ещё стартует (продолжаем polling);
 * - {fatal: текст} — реально упал (показываем причину + «Повторить»);
 * - null — нет Tauri и нет ?daemon= (хаб-режим). */
async function detectDaemon() {
  try {
    const tauri = window.__TAURI__;
    if (tauri && tauri.core && typeof tauri.core.invoke === "function") {
      const info = await tauri.core.invoke("get_daemon_info");
      if (info && info.ready && info.url) return { url: String(info.url).replace(/\/+$/, ""), token: String(info.token || "") };
      if (info && info.starting) return { starting: true };
      if (info && info.error) return { fatal: String(info.error) };
      if (info && info.ready === false) return { fatal: "демон не поднимался (см. daemon.log)" };
    }
  } catch (e) {
    // aclfix: не глотаем ошибку IPC молча — сохраняем точный текст; если отказ
    // явно фатальный (ACL-запрет / команда не найдена), прерываем polling сразу
    // с реальной причиной вместо 20 секунд тишины.
    LOCAL.lastInvokeError = String((e && e.message) || e);
    if (/not allowed by ACL|not found/i.test(LOCAL.lastInvokeError)) {
      return { fatal: "invoke('get_daemon_info') отклонён Tauri IPC: " + LOCAL.lastInvokeError };
    }
  }
  try {
    const q = new URLSearchParams(location.search);
    const d = q.get("daemon");
    if (d) return { url: d.replace(/\/+$/, ""), token: q.get("token") || "" };
  } catch (e) { /* location.search недоступен — молча */ }
  return null;
}

/* bootfix: устойчивый handshake с демоном. Polling detectDaemon() каждые 500 мс
 * до 20 с + подписка на daemon://ready (если window.__TAURI__.event доступен):
 * событие будит цикл раньше шага polling'а. Во время ожидания — спокойный статус
 * «Подключаю локальное ядро…». При успехе LOCAL заполнен и возвращено true; при
 * отказе (фатальная ошибка или 20 с тишины) — экран с реальной причиной и кнопкой
 * «Повторить» (перезапуск connectLocalDaemon без перезагрузки окна). */
async function connectLocalDaemon() {
  const DEADLINE_MS = 20000;
  const t0 = Date.now();
  let eventWake = false;
  try {
    const ev = window.__TAURI__ && window.__TAURI__.event;
    if (ev && typeof ev.listen === "function") {
      ev.listen("daemon://ready", () => { eventWake = true; }).catch(() => { /* нет подписки — polling */ });
    }
  } catch (e) { /* событий нет — только polling */ }
  setBootStatus("Подключаю локальное ядро…");
  for (;;) {
    const r = await detectDaemon();
    if (r && r.url) {
      LOCAL.active = true;
      LOCAL.url = r.url;
      LOCAL.token = r.token;
      return true;
    }
    if (r && r.fatal) { showDaemonFatal(r.fatal); return false; }
    if (Date.now() - t0 > DEADLINE_MS) {
      showDaemonFatal(
        "локальный демон не ответил за 20 секунд" +
          (LOCAL.lastInvokeError ? " — последняя ошибка invoke: " + LOCAL.lastInvokeError : "") +
          " — проверь daemon.log в папке данных приложения"
      );
      return false;
    }
    // Ждём 500 мс, но по событию daemon://ready просыпаемся раньше.
    const wake = eventWake;
    eventWake = false;
    await new Promise((res) => setTimeout(res, wake ? 50 : 500));
  }
}

/* bootfix: спокойный статус ожидания в ленте (вместо «демон: ошибка»). */
function setBootStatus(text) {
  const m = $("#messages");
  if (m) m.innerHTML = '<div class="empty">' + text + "</div>";
  setStatus(text);
}

/* bootfix: честный экран отказа: реальная причина + кнопка «Повторить»
 * (перезапускает handshake без перезагрузки окна). */
function showDaemonFatal(reason) {
  const m = $("#messages");
  if (m) m.innerHTML = "";
  const box = document.createElement("div");
  box.className = "empty";
  const p = document.createElement("div");
  p.textContent = "Локальный демон недоступен: " + reason;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "Повторить";
  btn.addEventListener("click", async () => {
    box.remove();
    const ok = await connectLocalDaemon();
    if (ok) initLocalDaemon();
  });
  box.appendChild(p);
  box.appendChild(document.createElement("br"));
  box.appendChild(btn);
  if (m) m.appendChild(box);
  const who = $("#who");
  if (who) who.textContent = "демон: ошибка";
  setStatus("local-mode: демон не найден");
}

/* fetch-обёртка: базовый URL демона + Bearer-токен. Ответ JSON — парсим,
 * пустое тело — null, иначе текст. Ошибка HTTP — исключение с телом ответа. */
async function dfetch(path, opts = {}) {
  const headers = Object.assign({ "Content-Type": "application/json" }, opts.headers || {});
  if (LOCAL.token) headers["Authorization"] = "Bearer " + LOCAL.token;
  const r = await fetch(LOCAL.url + path, Object.assign({}, opts, { headers }));
  if (!r.ok) {
    let t = "";
    try { t = await r.text(); } catch (e) { /* тело недоступно */ }
    const err = new Error(t || "HTTP " + r.status);
    err.status = r.status;   // Этап 5: статус для разбора 401/403/413/422/502/503 (голос, карточка «Модель не настроена»)
    err.bodyText = t;        // Этап 5: сырое тело ответа (detail из JSON-ошибок демона/сервера)
    throw err;
  }
  if (r.status === 204) return null;
  const ct = r.headers.get("content-type") || "";
  return ct.indexOf("json") >= 0 ? r.json() : r.text();
}

/* URL артефакта апдейта через reverse-proxy демона: если сервер отдал абсолютный
 * URL другого origin с путём /hub/…, переносим путь на origin демона (same-origin
 * контракт: /hub/* работает через прокси демона). В хаб-режиме — URL как есть. */
function localHubUrl(u) {
  if (!LOCAL.active) return u;
  try {
    const parsed = new URL(u, LOCAL.url + "/");
    if (parsed.origin !== LOCAL.url && parsed.pathname.indexOf("/hub") === 0) {
      return LOCAL.url + parsed.pathname + parsed.search;
    }
    return parsed.href;
  } catch (e) { return u; }
}

/* ---------- local-mode: инициализация ---------- */
async function initLocalDaemon() {
  initLocalUi();      // скрыть hub-специфику, показать блок «Проект» и сегмент режима
  wireLocalControls(); // кнопки: папка, переиндексация, Plan/Build
  wireModelsUi();     // Этап 5: панель «Модели и API», чип модели, кнопка сайдбара
  await refreshDaemonStatus(); // /api/status → workspace, mode, mcp, eyes, index
  refreshLocalSettings(); // Этап 5: GET /api/settings → кеш + чип модели (тихо при ошибке)
  if (!LOCAL.statusTimer) LOCAL.statusTimer = setInterval(refreshDaemonStatus, 15000);
  daemonNewSession(); // пустая лента + сброс сессии
}

/* Скрыть hub-специфичные блоки (в local-mode у демона нет тредов/ассистентов/модалов
 * хаба) и показать локальные: #project-block + #mode-seg. Блок авторизации (#auth)
 * остаётся в HTML, но не показывается — boot() в local-mode сразу зовёт showApp(). */
function initLocalUi() {
  const hide = (sel) => { const el = $(sel); if (el) el.classList.add("hidden"); };
  hide("#search"); hide("#assistants-bar");
  hide("#btn-agent"); hide("#btn-harness"); hide("#btn-watchdog");
  hide("#btn-memory"); hide("#btn-usage"); hide("#btn-voices"); hide("#btn-logout");
  hide("#persona-selector"); hide("#btn-memory-badge");
  hide("#btn-export-md"); hide("#btn-export-json"); hide("#btn-del-thread");
  const pb = $("#project-block"); if (pb) pb.classList.remove("hidden");
  const seg = $("#mode-seg"); if (seg) seg.classList.remove("hidden");
  $("#chat-title").textContent = "Rui Desktop — локальный демон";
}

function wireLocalControls() {
  const pf = $("#btn-pick-folder");
  if (pf) pf.addEventListener("click", pickFolder);
  const ri = $("#btn-reindex");
  if (ri) ri.addEventListener("click", () => {
    if (!LOCAL.workspace) { setStatus("Папка проекта не выбрана"); return; }
    setWorkspace(LOCAL.workspace, true);
  });
  const mp = $("#mode-plan");
  if (mp) mp.addEventListener("click", () => setModeUi("plan", true));
  const mb = $("#mode-build");
  if (mb) mb.addEventListener("click", () => setModeUi("build", true));
}

/* ---------- local-mode: статус демона / проект ---------- */
function baseName(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s;
}

async function refreshDaemonStatus() {
  try {
    const s = await dfetch("/api/status");
    LOCAL.workspace = s.workspace || "";
    if (s.mode) setModeUi(s.mode, false); // дефолт режима при загрузке — из /api/status (без POST)
    const pn = $("#project-name");
    if (pn) {
      pn.textContent = LOCAL.workspace ? baseName(LOCAL.workspace) : "папка не выбрана";
      pn.title = LOCAL.workspace || "";
    }
    renderProjectStatus(s);
    // bootfix: пока MCP в 'starting' — тихие перепроверки /api/status (≤3, раз в 2 с),
    // чтобы зелёные точки в сайдбаре обновились сами после готовности MCP.
    const mcpSt = s.mcp || {};
    if (Object.keys(mcpSt).some((k) => mcpSt[k] === "starting") && (LOCAL.mcpRechecks || 0) < 3) {
      LOCAL.mcpRechecks = (LOCAL.mcpRechecks || 0) + 1;
      setTimeout(refreshDaemonStatus, 2000);
    }
    const who = $("#who");
    if (who) who.textContent = "демон v" + (s.version || "?") + (s.mode ? " · " + s.mode : "");
  } catch (e) {
    const pn = $("#project-name");
    if (pn) pn.textContent = "демон недоступен";
    setStatus("демон: " + e.message);
  }
}

/* Компактный чип статуса: точка (цвет по состоянию) + подпись. */
function psChip(label, st) {
  const chip = document.createElement("span");
  const cls = st === "ok" ? "ps-ok" : st === "error" ? "ps-err" : st === "down" ? "ps-down" : "ps-idle";
  chip.className = "ps-chip " + cls;
  chip.title = label + ": " + (st || "—");
  const dot = document.createElement("span");
  dot.className = "ps-dot";
  const txt = document.createElement("span");
  txt.textContent = label;
  chip.appendChild(dot);
  chip.appendChild(txt);
  return chip;
}

/* Статус ручек/глазок: список MCP (ok/error/down) + screen_capture/screen_ocr + index. */
function renderProjectStatus(s) {
  const box = $("#project-status");
  if (!box) return;
  box.innerHTML = "";
  const mcp = s.mcp || {};
  for (const name of Object.keys(mcp)) box.appendChild(psChip(name, mcp[name]));
  const eyes = s.eyes || {};
  if (eyes.screen_capture != null) box.appendChild(psChip("capture", eyes.screen_capture));
  if (eyes.screen_ocr != null) box.appendChild(psChip("ocr", eyes.screen_ocr));
  const idx = s.index;
  if (idx != null) {
    if (typeof idx === "string") box.appendChild(psChip("index", idx));
    else if (typeof idx === "object") {
      // Толерантно: index может быть {status} или счётчиками файлов/чанков
      const st = idx.status || (idx.error ? "error" : "ok");
      let label = "index";
      if (idx.files != null || idx.chunks != null) {
        label += " ·" + (idx.files != null ? idx.files + "ф" : "") + (idx.chunks != null ? idx.chunks + "ч" : "");
      }
      box.appendChild(psChip(label, st));
    }
  }
  if (!box.childNodes.length) box.appendChild(psChip("статус", "down"));
}

/* ---------- local-mode: проект — выбор папки / переиндексация ---------- */
async function pickFolder() {
  try {
    const tauri = window.__TAURI__;
    if (!(tauri && tauri.core && typeof tauri.core.invoke === "function")) {
      setStatus("Выбор папки доступен только в десктоп-окне (Tauri)");
      return;
    }
    let path = await tauri.core.invoke("pick_folder");
    if (path && typeof path === "object") path = path.path || path.folder || null; // толерантно
    if (!path) return; // пользователь отменил диалог
    await setWorkspace(String(path), true);
  } catch (e) { setStatus("Папка: " + e.message); }
}

async function setWorkspace(path, reindex) {
  setStatus(reindex ? "Ставлю проект и запускаю индексацию…" : "Ставлю папку проекта…");
  try {
    await dfetch("/api/workspace", { method: "POST", body: JSON.stringify({ path, reindex: !!reindex }) });
    await refreshDaemonStatus();
    setStatus(reindex ? "Проект выбран — индексация…" : "Папка проекта задана");
  } catch (e) { setStatus("Проект: " + e.message); }
}

/* ---------- local-mode: режим Plan/Build ---------- */
/* persist=true (клик пользователя) — POST /api/mode; persist=false (загрузка из
 * /api/status) — только UI, без запроса на смену режима. */
function setModeUi(mode, persist) {
  LOCAL.mode = mode === "build" ? "build" : "plan";
  const p = $("#mode-plan"), b = $("#mode-build");
  if (p) { p.classList.toggle("active", LOCAL.mode === "plan"); p.setAttribute("aria-pressed", LOCAL.mode === "plan" ? "true" : "false"); }
  if (b) { b.classList.toggle("active", LOCAL.mode === "build"); b.setAttribute("aria-pressed", LOCAL.mode === "build" ? "true" : "false"); }
  if (persist) {
    dfetch("/api/mode", { method: "POST", body: JSON.stringify({ mode: LOCAL.mode }) })
      .then(() => setStatus("Режим: " + LOCAL.mode))
      .catch((e) => setStatus("Режим: " + e.message));
  }
}

/* ============================================================================
 * Этап 5: «Модели и API» — панель настроек, чип модели, карточка «Модель не настроена»
 * ============================================================================
 * Контракт демона:
 *    GET  /api/settings → {providers:[{name,displayName?,baseURL,model,models:[...],keyStatus}],
 *                          activeProvider, activeModel, hubUrl}
 *    POST /api/settings {provider?, baseURL?, apiKey?, model?, hubUrl?}
 *    POST /api/model    {provider, model}
 * Точка входа: #btn-models (сайдбар) → openModelsPanel(); дубль — секция «Модели и API»
 * в #settings-panel (открывается и штатным ⚙ #btn-settings). Данные заполняются из
 * GET /api/settings при открытии панели; кеш — LOCAL.settings (обновляется также
 * после сохранения и смены модели — питает чип #model-chip в composer). */
const MODEL_PRESETS = [
  { key: "rui-local", label: "Rui Сервер (локальный)", baseURL: "http://192.168.159.216:4000", model: "qwen4-35b-a3b", models: ["qwen4-35b-a3b"] },
  { key: "deepseek", label: "DeepSeek", baseURL: "https://api.deepseek.com", model: "deepseek-chat", models: ["deepseek-chat"] },
  { key: "gemini", label: "Gemini (OpenAI-compat)", baseURL: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-flash", models: ["gemini-2.5-flash"] },
  { key: "openrouter", label: "OpenRouter", baseURL: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini", models: ["openai/gpt-4o-mini"] },
  { key: "custom", label: "Свой OpenAI-совместимый", baseURL: "", model: "", models: [] },
];

function presetByKey(k) { for (const p of MODEL_PRESETS) if (p.key === k) return p; return null; }

/* Активная запись провайдера из кеша GET /api/settings (терпимо: providers — массив). */
function activeProviderEntry() {
  const s = LOCAL.settings;
  if (!s || !Array.isArray(s.providers)) return null;
  for (const p of s.providers) if (p && p.name === s.activeProvider) return p;
  return s.providers[0] || null;
}

/* Обновить кеш настроек + перерисовать чип и панель (вызовы: init, открытие панели,
 * после сохранения). Ошибка GET — кеш обнуляется, UI деградирует молча (чип скроется). */
async function refreshLocalSettings() {
  try {
    const s = await dfetch("/api/settings");
    LOCAL.settings = (s && typeof s === "object") ? s : null;
  } catch (e) { LOCAL.settings = null; }
  renderModelChip();
  renderModelsPanel();
  return LOCAL.settings;
}

/* Открыть панель: показать #settings-panel, активировать секцию «Модели и API»
 * (общая механика initSettingsNav — клик по .sp-nav-btn), заполнить поля из кеша. */
function openModelsPanel() {
  if (!LOCAL.active) { uiToast("Настройки моделей доступны в локальном режиме (Rui Desktop)", "err"); return; }
  const p = $("#settings-panel");
  if (p) p.classList.remove("hidden");
  const navBtn = document.querySelector('#settings-nav .sp-nav-btn[data-section="models"]');
  if (navBtn) navBtn.click();
  loadSamplingPanel(); // панель общая с ⚙ — заполняем и ручки (терпимо к отсутствию DOM)
  syncTelemetryToggle();
  const msg = $("#sp-models-msg");
  if (msg) msg.classList.add("hidden");
  refreshLocalSettings();
}

/* Заполнить поля панели из кеша: провайдер (пресет или своё имя), Base URL, модель,
 * статус ключа, datalist моделей. API Key обратно с демона не приходит — поле пустое. */
function renderModelsPanel() {
  const sel = $("#sp-provider");
  if (!sel) return;
  const s = LOCAL.settings;
  const ap = activeProviderEntry();
  const activeName = s ? String(s.activeProvider || (ap && ap.name) || "") : "";
  sel.innerHTML = "";
  const known = new Set();
  for (const pr of MODEL_PRESETS) {
    const o = document.createElement("option");
    o.value = pr.key; o.textContent = pr.label;
    sel.appendChild(o); known.add(pr.key);
  }
  if (activeName && !known.has(activeName)) { // провайдер демона вне пресетов — своя опция
    const o = document.createElement("option");
    o.value = activeName; o.textContent = (ap && ap.displayName) || activeName;
    sel.appendChild(o);
  }
  // Выбранный пресет: точное совпадение имени, затем displayName/подстрока, иначе «Свой».
  let chosen = "custom";
  if (presetByKey(activeName)) chosen = activeName;
  else if (ap && ap.displayName) {
    for (const pr of MODEL_PRESETS) {
      if (pr.key === "custom") continue;
      if (pr.label === ap.displayName || (activeName && (activeName.indexOf(pr.key) >= 0 || pr.key.indexOf(activeName) >= 0))) { chosen = pr.key; break; }
    }
  }
  sel.value = chosen;
  const pr = presetByKey(chosen);
  const src = ap || pr || {};
  $("#sp-base-url").value = src.baseURL || (pr ? pr.baseURL : "");
  $("#sp-model").value = src.model || (pr ? pr.model : "");
  $("#sp-api-key").value = ""; // ключ не возвращается — пусто = оставить сохранённый на демоне
  // Hub-поля (интеграция lead): URL из settings, токен обратно не приходит — статус по hubTokenSet.
  const hubUrlEl = $("#sp-hub-url");
  if (hubUrlEl) hubUrlEl.value = (s && typeof s.hubUrl === "string") ? s.hubUrl : "";
  const hubTokEl = $("#sp-hub-token");
  if (hubTokEl) hubTokEl.value = "";
  renderHubStatus(s && s.hubTokenSet);
  renderKeyStatus(src.keyStatus);
  renderModelDatalist(src);
}

/* Статус hub-токена из hubTokenSet (bool): «Токен сохранён» / «Токен не задан». */
function renderHubStatus(set) {
  const el = $("#sp-hub-status");
  if (!el) return;
  el.textContent = set ? "Токен сохранён" : "Токен не задан";
  el.classList.toggle("sp-key-ok", !!set);
  el.classList.toggle("sp-key-missing", !set);
}

/* Статус ключа из keyStatus: «Ключ сохранён» / «Ключ не задан» (терпимо к значениям поля). */
function renderKeyStatus(keyStatus) {
  const el = $("#sp-key-status");
  if (!el) return;
  const ks = String(keyStatus == null ? "" : keyStatus).toLowerCase();
  const saved = !!ks && ks !== "missing" && ks !== "none" && ks !== "unset" && ks !== "no" && ks !== "empty";
  el.textContent = saved ? "Ключ сохранён" : "Ключ не задан";
  el.classList.toggle("sp-key-ok", saved);
  el.classList.toggle("sp-key-missing", !saved);
}

/* Datalist модели: models активного провайдера (или его model как фолбэк). */
function renderModelDatalist(src) {
  const dl = $("#sp-model-list");
  if (!dl) return;
  dl.innerHTML = "";
  const models = (src && Array.isArray(src.models) && src.models.length) ? src.models
    : (src && src.model ? [src.model] : []);
  for (const m of models) {
    const o = document.createElement("option");
    o.value = String(m);
    dl.appendChild(o);
  }
}

/* «Проверить и сохранить»: POST /api/settings → GET /api/settings → inline-статус.
 * apiKey уходит только непустым (пустое поле = оставить сохранённый ключ). */
async function saveModelsSettings() {
  if (!LOCAL.active) return;
  const msg = $("#sp-models-msg");
  const btn = $("#sp-models-save");
  const body = {
    provider: $("#sp-provider").value || undefined,
    baseURL: ($("#sp-base-url").value || "").trim(),
    model: ($("#sp-model").value || "").trim(),
  };
  const key = $("#sp-api-key").value;
  if (key) body.apiKey = key;
  // Hub (интеграция lead): URL всегда (пустая строка = очистить), токен только непустым.
  const hubUrlEl = $("#sp-hub-url");
  if (hubUrlEl) body.hubUrl = hubUrlEl.value.trim();
  const hubTok = ($("#sp-hub-token").value || "").trim();
  if (hubTok) body.hubToken = hubTok;
  btn.disabled = true;
  msg.classList.add("hidden");
  try {
    await dfetch("/api/settings", { method: "POST", body: JSON.stringify(body) });
    const s = await refreshLocalSettings(); // GET /api/settings → кеш + чип + панель
    LOCAL.noKeyShown = false; // успех — карточка «Модель не настроена» может появиться снова
    const am = (s && s.activeModel) || body.model || "?";
    msg.textContent = "Сохранено, активная модель: " + am;
    msg.className = "sp-hint sp-models-ok";
    msg.classList.remove("hidden");
    uiToast("Сохранено, активная модель: " + am, "ok");
  } catch (e) {
    msg.textContent = "Ошибка: " + ((e && e.message) || "сервер недоступен");
    msg.className = "sp-hint sp-models-err";
    msg.classList.remove("hidden");
  } finally {
    btn.disabled = false;
  }
}

/* ---------- чип модели в composer (#model-chip) ---------- */
/* Список — модели активного провайдера из кеша GET /api/settings (фолбэки: model
 * провайдера, activeModel). Нет кеша/списка — чип скрыт. */
function renderModelChip() {
  const sel = $("#model-chip");
  if (!sel) return;
  const s = LOCAL.settings;
  if (!s) { sel.classList.add("hidden"); return; }
  const ap = activeProviderEntry();
  const models = (ap && Array.isArray(ap.models) && ap.models.length) ? ap.models
    : (ap && ap.model ? [ap.model] : (s.activeModel ? [s.activeModel] : []));
  const prev = sel.value || String(s.activeModel || "");
  sel.innerHTML = "";
  for (const m of models) {
    const o = document.createElement("option");
    o.value = String(m); o.textContent = String(m);
    sel.appendChild(o);
  }
  const strs = models.map(String);
  if (s.activeModel && strs.indexOf(String(s.activeModel)) >= 0) sel.value = String(s.activeModel);
  else if (prev && strs.indexOf(prev) >= 0) sel.value = prev;
  sel.classList.toggle("hidden", !models.length);
  sel.title = "Модель: " + (s.activeModel || "?") + " — быстрый переключатель (модели активного провайдера)";
}

/* Смена модели: POST /api/model {provider, model}; чат НЕ сбрасывается; ошибка — тост. */
async function switchModel(model) {
  const s = LOCAL.settings;
  const ap = activeProviderEntry();
  const provider = s ? (s.activeProvider || (ap && ap.name) || "") : "";
  if (!provider || !model) return;
  try {
    await dfetch("/api/model", { method: "POST", body: JSON.stringify({ provider, model }) });
    if (s) s.activeModel = model;
    const sel = $("#model-chip");
    if (sel) sel.title = "Модель: " + model + " — быстрый переключатель (модели активного провайдера)";
    uiToast("Модель: " + model, "ok");
  } catch (e) {
    uiToast("Смена модели: " + ((e && e.message) || "ошибка"), "err");
  }
}

/* ---------- карточка «Модель не настроена» (первый запуск без ключа) ---------- */
/* Триггер: SSE kind=error или ошибка dfetch (401/403) с сообщением про ключ/
 * авторизацию/401. Один раз за сессию до успеха (LOCAL.noKeyShown; сброс — kind=done
 * и успешное сохранение настроек). Кнопка «Настроить модель» → openModelsPanel(). */
const NOKEY_RE = /(ключ|авторизац|401|403|api[\s_-]?key|unauthorized|not\s+configured|не\s+настроен|no\s+key)/i;

function maybeShowNoKeyCard(detail, box) {
  if (LOCAL.noKeyShown) return;
  const text = String(detail || "");
  if (!NOKEY_RE.test(text)) return;
  LOCAL.noKeyShown = true;
  if (!box) box = $("#messages");
  if (box && box.querySelector(".empty")) box.innerHTML = "";
  const card = document.createElement("div");
  card.className = "nokey-card";
  const title = document.createElement("div");
  title.className = "nokey-title";
  title.textContent = "Модель не настроена";
  const txt = document.createElement("div");
  txt.className = "nokey-text";
  txt.textContent = text || "Демон не смог достучаться до модели — проверь провайдера и API-ключ.";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "nokey-btn";
  btn.textContent = "Настроить модель";
  btn.addEventListener("click", () => openModelsPanel());
  card.appendChild(title);
  card.appendChild(txt);
  card.appendChild(btn);
  box.appendChild(card);
  box.scrollTop = box.scrollHeight;
}

/* Проводка элементов этапа 5 (вызывается из initLocalDaemon). */
function wireModelsUi() {
  const bm = $("#btn-models");
  if (bm) bm.addEventListener("click", openModelsPanel);
  const sel = $("#sp-provider");
  if (sel) sel.addEventListener("change", () => {
    const pr = presetByKey(sel.value);
    if (!pr) return;
    if (pr.key !== "custom") { // пресет заполняет поля своими дефолтами
      $("#sp-base-url").value = pr.baseURL;
      $("#sp-model").value = pr.model;
      renderModelDatalist(pr);
    } else {
      renderModelDatalist({ models: [] }); // «Свой» — поля остаются как есть, datalist чист
    }
  });
  const kt = $("#sp-key-toggle");
  if (kt) kt.addEventListener("click", () => {
    const inp = $("#sp-api-key");
    const show = inp.type === "password";
    inp.type = show ? "text" : "password";
    kt.textContent = show ? "🙈" : "👁";
    kt.title = show ? "Скрыть ключ" : "Показать ключ";
  });
  const sv = $("#sp-models-save");
  if (sv) sv.addEventListener("click", saveModelsSettings);
  const chip = $("#model-chip");
  if (chip) chip.addEventListener("change", () => switchModel(chip.value));
}

/* ---------- local-mode: чат (отправка + SSE-рендер) ---------- */
function daemonNewSession() {
  closeDaemonStream();
  LOCAL.sessionId = null;
  LOCAL.curAsst = null;
  $("#messages").innerHTML = '<div class="empty">Напиши первое сообщение — демон на связи</div>';
  $("#chat-title").textContent = "Новый чат";
  setStatus("");
  if (isMobileUI()) setSidebarOpen(false);
}

function endStreamingUi() {
  state.streaming = false;
  $("#btn-send").classList.remove("hidden");
  $("#btn-stop").classList.add("hidden");
}

function closeDaemonStream() {
  if (LOCAL.es) { try { LOCAL.es.close(); } catch (e) { /* уже закрыт */ } LOCAL.es = null; }
}

/* Tool-блок демона: .tool-details > .tool-head (статус ⏳/✓/✗ + имя) + .tool-body.
 * Возвращает { box, setState(st, extra) } — статус меняется по tool_done/tool_error. */
function daemonToolBlock(name, argsBrief) {
  const box = document.createElement("div");
  box.className = "tool-details";
  const head = document.createElement("div");
  head.className = "tool-head";
  const icon = document.createElement("span");
  const nm = document.createElement("span");
  nm.className = "tool-name";
  nm.textContent = String(name || "tool");
  head.appendChild(icon);
  head.appendChild(nm);
  const body = document.createElement("div");
  body.className = "tool-body";
  if (argsBrief != null && argsBrief !== "") {
    const a = document.createElement("div");
    a.className = "tool-args";
    a.textContent = typeof argsBrief === "string" ? argsBrief : JSON.stringify(argsBrief, null, 2);
    body.appendChild(a);
  }
  box.appendChild(head);
  box.appendChild(body);
  wireDisclosure(box, head, body); // свёрнут по умолчанию, клик по head раскрывает
  return {
    box,
    setState(st, extra) {
      if (st === "ok") { icon.className = "tool-status tool-status-ok"; icon.textContent = "✓"; icon.title = "инструмент выполнен"; }
      else if (st === "err") { icon.className = "tool-status tool-status-err"; icon.textContent = "✗"; icon.title = "ошибка вызова инструмента"; }
      else { icon.className = "tool-status tool-status-run"; icon.textContent = "⏳"; icon.title = "инструмент выполняется…"; }
      if (extra != null && extra !== "") {
        const d = document.createElement("div");
        d.className = "tool-result";
        d.textContent = typeof extra === "string" ? extra : JSON.stringify(extra, null, 2);
        body.appendChild(d);
        if (box.classList.contains("open")) body.style.maxHeight = body.scrollHeight + "px"; // контент вырос, пока раскрыт
      }
    },
  };
}

/* Approval-карточка прямо в чате: «Агент запрашивает действие: <name> <argsBrief>»
 * + [Разрешить] [Отклонить] → POST /api/approve {approvalId, allow}. Карточка
 * исчезает после ответа (успешного POST). */
function makeApprovalCard(ev, box) {
  const card = document.createElement("div");
  card.className = "approval-card";
  const txt = document.createElement("div");
  txt.className = "approval-text";
  txt.textContent = "Агент запрашивает действие: " + (ev.name || "?") + " " + (ev.argsBrief || "");
  const row = document.createElement("div");
  row.className = "approval-actions";
  const mk = (label, allow, cls) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = label;
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        await dfetch("/api/approve", { method: "POST", body: JSON.stringify({ approvalId: ev.approvalId, allow }) });
        card.remove(); // карточка исчезает после ответа
      } catch (e) {
        b.disabled = false;
        setStatus("Approve: " + e.message);
      }
    });
    return b;
  };
  row.appendChild(mk("Разрешить", true, "approval-allow"));
  row.appendChild(mk("Отклонить", false, "approval-deny"));
  card.appendChild(txt);
  card.appendChild(row);
  box.appendChild(card);
  box.scrollTop = box.scrollHeight;
}

/* Отправка в local-mode: POST /api/chat/send → SSE-стрим /api/chat/stream. */
async function daemonSend(text) {
  const box = $("#messages");
  if (box.querySelector(".empty")) box.innerHTML = "";

  // оптимистичный показ сообщения пользователя (DSH UI: .msg-user + .bubble-user)
  const userEl = document.createElement("div");
  userEl.className = "msg msg-user";
  const userBubble = document.createElement("div");
  userBubble.className = "bubble-user";
  userBubble.textContent = text;
  userEl.appendChild(userBubble);
  box.appendChild(userEl);
  box.scrollTop = box.scrollHeight;

  state.streaming = true;
  $("#btn-send").classList.add("hidden");
  $("#btn-stop").classList.remove("hidden");
  setStatus("генерация…");

  try {
    const data = await dfetch("/api/chat/send", {
      method: "POST",
      body: JSON.stringify({ sessionId: LOCAL.sessionId, text }),
    });
    if (data && data.sessionId) LOCAL.sessionId = data.sessionId;
  } catch (e) {
    endStreamingUi();
    const errEl = document.createElement("div");
    errEl.className = "msg error-msg";
    errEl.textContent = "Ошибка отправки: " + e.message;
    box.appendChild(errEl);
    setStatus("");
    maybeShowNoKeyCard(e.message, box); // Этап 5: 401/403/ключ → карточка «Модель не настроена»
    throw e;
  }

  // заглушка ответа ассистента (стрим будет дописывать сюда)
  const asstEl = document.createElement("div");
  asstEl.className = "msg msg-assistant stream-cursor";
  const asstBody = document.createElement("div");
  asstBody.className = "body";
  asstEl.appendChild(asstBody);
  box.appendChild(asstEl);
  LOCAL.curAsst = { el: asstEl, body: asstBody, acc: "" };
  openDaemonStream(box);
}

/* SSE через EventSource (EventSource не умеет заголовки — токен в ?token=).
 * Рендер событий контракта: delta, reasoning, tool_start/tool_done/tool_error,
 * approval_required, budget, done, error. */
function openDaemonStream(box) {
  closeDaemonStream(); // предыдущий стрим — закрыть
  const qs = "?sessionId=" + encodeURIComponent(LOCAL.sessionId || "") + "&token=" + encodeURIComponent(LOCAL.token || "");
  const es = new EventSource(LOCAL.url + "/api/chat/stream" + qs);
  LOCAL.es = es;
  const cur = LOCAL.curAsst;
  let reasonBox = null;
  let reasoningText = "";
  const toolBoxes = {}; // toolId → { box, setState }
  let finished = false;

  const finishStream = () => {
    if (finished) return;
    finished = true;
    closeDaemonStream();
    if (cur) cur.el.classList.remove("stream-cursor");
    endStreamingUi();
    LOCAL.curAsst = null;
  };

  es.onmessage = (ev) => {
    let e;
    try { e = JSON.parse(ev.data); } catch (err) { return; } // битый кадр — пропускаем
    // Контракт демона: data: {kind, payload:{...}} — разворачиваем payload в событие (kind сохраняется).
    if (e && e.payload && typeof e.payload === "object") Object.assign(e, e.payload);
    const kind = e.kind;
    if (kind === "delta") {
      const t = e.text != null ? e.text : (e.delta != null ? e.delta : "");
      cur.acc += String(t);
      cur.body.textContent = cur.acc; // live-текст; markdown — на done
      box.scrollTop = box.scrollHeight;
    } else if (kind === "reasoning") {
      // live-блок размышления: .reasoning > .reasoning-head + .reasoning-body (свёрнут)
      reasoningText += String(e.text != null ? e.text : (e.delta != null ? e.delta : ""));
      if (!reasonBox) {
        reasonBox = makeReasoningBlock("💭 Обдумывает…", "");
        cur.el.insertBefore(reasonBox, cur.body);
      }
      const rBody = reasonBox.querySelector(".reasoning-body");
      const rHead = reasonBox.querySelector(".reasoning-head");
      rBody.textContent = reasoningText;
      rHead.textContent = "💭 Обдумывает… ~" + Math.max(1, Math.round(reasoningText.length / 4)) + " токенов";
      if (reasonBox.classList.contains("open")) rBody.style.maxHeight = rBody.scrollHeight + "px";
      box.scrollTop = box.scrollHeight;
    } else if (kind === "tool_start") {
      const id = String(e.toolId != null ? e.toolId : (e.id != null ? e.id : (e.name || "t" + Object.keys(toolBoxes).length)));
      const args = e.args != null ? e.args : e.arguments;
      const tb = daemonToolBlock(e.name || "tool", args);
      toolBoxes[id] = tb;
      cur.el.insertBefore(tb.box, cur.body); // tool-блоки над текстом ответа (контракт рендера)
      box.scrollTop = box.scrollHeight;
    } else if (kind === "tool_done") {
      const id = String(e.toolId != null ? e.toolId : (e.id != null ? e.id : ""));
      const tb = toolBoxes[id];
      const res = e.result != null ? e.result : (e.output != null ? e.output : e.response);
      if (tb) tb.setState("ok", res);
    } else if (kind === "tool_error") {
      const id = String(e.toolId != null ? e.toolId : (e.id != null ? e.id : ""));
      const tb = toolBoxes[id];
      const msg = e.error != null ? e.error : (e.message != null ? e.message : "ошибка вызова");
      if (tb) tb.setState("err", msg);
    } else if (kind === "approval_required") {
      makeApprovalCard(e, box);
    } else if (kind === "budget") {
      // бюджет шагов/токенов — честная строка статуса (толерантно к полям события)
      setStatus("бюджет: " + (e.text || (e.percent != null ? e.percent + "% (prompt " + (e.promptTokens != null ? e.promptTokens : "?") + " токенов)" : (e.detail || JSON.stringify(e)))));
    } else if (kind === "done") {
      LOCAL.noKeyShown = false; // Этап 5: успех — карточка «Модель не настроена» обнуляется
      finishStream();
      if (cur.acc) renderMarkdown(cur.body, cur.acc); // финальная перерисовка: markdown + код
      else if (reasoningText) {
        // крайний случай: весь бюджет ушёл в размышление — честно говорим об этом
        const note = document.createElement("div");
        note.className = "sp-hint";
        note.textContent = "Ответ не сформирован: бюджет ушёл в размышление.";
        cur.el.appendChild(note);
      }
      if (reasonBox) {
        const rHead = reasonBox.querySelector(".reasoning-head");
        if (rHead) rHead.textContent = "💭 Размышление (~" + Math.max(1, Math.round(reasoningText.length / 4)) + " токенов)";
      }
      if (e.metrics) {
        const meta = document.createElement("div");
        meta.className = "meta";
        meta.textContent = [e.metrics.model, e.metrics.tokens != null ? e.metrics.tokens + " токенов" : null,
          e.metrics.tok_per_s != null ? e.metrics.tok_per_s + " tok/s" : null,
          e.metrics.seconds != null ? e.metrics.seconds + " с" : null].filter(Boolean).join(" · ");
        cur.el.appendChild(meta);
      }
      setStatus("");
    } else if (kind === "error") {
      finishStream();
      const detail = e.detail || e.message || e.error || "неизвестная ошибка";
      if (cur.acc) {
        renderMarkdown(cur.body, cur.acc + "\n\n*(прервано: " + detail + ")*");
      } else {
        cur.el.remove();
        const errEl = document.createElement("div");
        errEl.className = "msg error-msg";
        errEl.textContent = "Ошибка: " + detail;
        box.appendChild(errEl);
      }
      setStatus("");
      maybeShowNoKeyCard(detail, box); // Этап 5: ошибка про ключ/авторизацию → карточка (1 раз за сессию)
    }
  };

  es.onerror = () => {
    // после done/error стрим закрыт нами — onerror игнорируем; иначе — обрыв связи
    if (LOCAL.es !== es || finished) return;
    finishStream();
    if (cur.acc) renderMarkdown(cur.body, cur.acc + "\n\n*(связь со стримом потеряна)*");
    else {
      cur.el.remove();
      const errEl = document.createElement("div");
      errEl.className = "msg error-msg";
      errEl.textContent = "Ошибка: стрим демона недоступен";
      box.appendChild(errEl);
    }
    setStatus("");
  };
}

/* Кнопка «Стоп» в local-mode: POST /api/stop + закрытие SSE; текущий ответ
 * помечаем «(остановлено)» и финализируем UI. */
async function daemonStop() {
  if (!state.streaming) return;
  closeDaemonStream();
  const cur = LOCAL.curAsst;
  if (cur) {
    cur.el.classList.remove("stream-cursor");
    if (cur.acc) renderMarkdown(cur.body, cur.acc + "\n\n*(остановлено)*");
    else cur.el.remove();
  }
  LOCAL.curAsst = null;
  endStreamingUi();
  setStatus("останавливаю…");
  try {
    await dfetch("/api/stop", { method: "POST", body: "{}" });
    setStatus("генерация остановлена");
  } catch (e) { setStatus("стоп: " + e.message); }
}

/* Старт приложения — после объявления всей секции LOCAL MODE (const в TDZ). */
boot();
