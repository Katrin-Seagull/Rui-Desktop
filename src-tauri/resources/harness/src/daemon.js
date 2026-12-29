#!/usr/bin/env node
// daemon.js — Этап 4: локальный демон для панели Rui-Desktop («руки и глазки»).
//
// Запуск: node daemon.js --port 0|N --token <secret> --workspace <dir> [--config <путь>] [--data-dir <dir>]
// Бинд только на 127.0.0.1. После бинда печатает В STDOUT РОВНО ОДНУ строку:
//   RUI_DAEMON_READY {"port":<port>,"pid":<pid>}
// (префиксная строка + машиночитаемый JSON; всё служебное — только в stderr).
//
// Этап 5 (DATA_DIR): все ИЗМЕНЯЕМЫЕ артефакты — строго в --data-dir (фолбэк process.cwd(),
// dev): config.json (первый запуск — копия HARNESS_ROOT/config.template.json), secrets.json
// (литеральные ключи провайдеров), sessions/, audit/ (+ очередь телеметрии pending-errors.jsonl),
// SQLite-каталоги project-index/project-memory (через env HARNESS_TOOLS_CONFIG в DATA_DIR).
// Код (src/, scripts/) остаётся read-only в HARNESS_ROOT.
//
// Zero npm deps: node:http, node:crypto, node:child_process, node:fs + внутренние
// ESM-модули src/. Auth на всех /api/*: Authorization: Bearer <token> ЛИБО ?token=
// (query — для EventSource). Нет/неверен → 401 JSON.
//
// Эндпоинты (все ответы JSON, UTF-8):
//   GET  /api/status                     → {version, workspace, mode, mcp, eyes, index}
//   GET  /api/settings                   → сводка провайдеров/моделей (ключи — только маскированный хвост)
//   POST /api/settings {…}               → провайдер/модель/ключ/hub.url; hot-reload БЕЗ перезапуска
//   POST /api/model {provider, model}    → переключение активной модели посреди чата
//   POST /api/workspace {path, reindex?} → смена рабочей папки (reindex — fail-open)
//   POST /api/mode {mode}                → 'plan'|'build' (иначе 400)
//   POST /api/chat/send {sessionId?, text} → запуск хода; ответ {sessionId}
//   GET  /api/chat/stream?sessionId=...  → SSE (text/event-stream)
//   POST /api/approve {approvalId, allow} → подтверждение мутации (таймаут 120 с, fail-closed)
//   POST /api/stop {sessionId?}          → останов текущего хода
//   ANY  /hub/*                          → реверс-прокси на hub.url (fail-open: 502)
//
// Контракт SSE-событий: каждое событие — `data: {"kind":...,"payload":{...}}\n\n`.
// Разрешённые kind (ровно эти):
//   delta             {text}
//   reasoning         {text}
//   tool_start        {name, args}
//   tool_done         {name, chars, pruned}
//   tool_error        {name, message}
//   approval_required {approvalId, name, argsBrief}
//   budget            {promptTokens, percent, threshold}
//   done              {stopReason?}
//   error             {message}
// РЕШЕНИЕ ПО «СТОПУ»: цикл лупа эмитит kind 'stopped' — демон транслирует его В ГОТОВОЕ
// событие done {stopReason: 'stopped'} (отдельный kind 'stopped' НЕ вводится: контракт
// SSE закрыт перечнем выше). Прочие события лупа (gate, compact_start, compact_done,
// loop_detected) в SSE НЕ пересылаются (контракт закрыт); бюджет по-прежнему пишется
// в аудит. Heartbeat-комментарии «: ping» каждые 25 с — не события.
//
// MCP: при старте поднимаются серверы из config.json через connectMcpServers (fail-open
// на КАЖДЫЙ сервер: падение одного не роняет демон и не блокирует старт; статус — в
// /api/status: ok|error|down). ensureHubTunnel/hubStartup НЕ вызываются: демон не трогает
// SSH-туннель и сервер veiro; /hub/* — честный прокси с 502 при недоступности.
//
// Завершение: SIGINT/SIGTERM → закрыть MCP-серверы и HTTP-сервер, выйти с кодом 0.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Provider, resolveApiKey, applyProviderUpdate } from './provider.js';
import { buildTools } from './tools.js';
import { SessionStore, eventsToMessages } from './session.js';
import { buildSystemPrompt } from './system.js';
import { AgentLoop } from './loop.js';
import { AuditLog } from './audit.js';
import { connectMcpServers } from './mcp.js';
import { normalizeMode } from './safety.js';
import { initTelemetry } from './telemetry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_ROOT = path.resolve(__dirname, '..');
const EYES_DIR = path.resolve(HARNESS_ROOT, 'scripts', 'eyes');

const MAX_BODY_BYTES = 10 * 1024 * 1024; // потолок тела запроса (защита от скотобоба)
const APPROVAL_TIMEOUT_MS = 120000;      // fail-closed: нет ответа 120 с → отказ
const HUB_TIMEOUT_MS = 15000;            // таймаут реверс-прокси на хаб
const INDEX_CACHE_MS = 15000;            // кэш index_status в /api/status

// Этап 5: пресет-модели провайдеров для /api/settings (константа; UI может вводить
// и произвольную строку). Честный минимум: модели, которые реально обслуживает
// развёртывание; текущая модель провайдера добавляется принудительно (см. _modelsFor).
const PROVIDER_MODEL_PRESETS = {
  gateway: ['qwen4-35b-a3b'],
  'rui-local': ['local'],
};

function pkgVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(HARNESS_ROOT, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function loadConfig(configPath) {
  const p = configPath ? path.resolve(configPath) : path.join(HARNESS_ROOT, 'config.json');
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    // BUNDLE (Этап 4): в собранном .exe config.json отсутствует (там были бы секреты) —
    // фолбэк на config.template.json рядом; плейсхолдеры переписывает bundleRewrite().
    const alt = path.join(path.dirname(p), 'config.template.json');
    try {
      raw = fs.readFileSync(alt, 'utf8');
      console.error(`[config] ${path.basename(p)} не найден — использую ${path.basename(alt)} (bundle-режим)`);
    } catch {
      throw new Error(`не удалось прочитать конфиг ${p}: ${e.message}`);
    }
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`битый JSON в конфиге ${p}: ${e.message}`);
  }
}

/**
 * BUNDLE (Этап 4): переписывание плейсхолдеров шаблона под установленное расположение.
 * <HARNESS> → каталог harness (рядом с src/, где живёт этот файл); command node.exe →
 * встроенный portable node.exe, если он положен рядом (CI кладёт его в resources/harness/);
 * env HARNESS_PYTHON вырезается (Python в .exe нет); safety.workspaceRoot-плейсхолдер →
 * --workspace. Серверы с enabled=false отбрасываются. На dev-машине (node.exe нет,
 * плейсхолдеров нет) функция — no-op.
 */
function bundleRewrite(cfg, workspace) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const root = HARNESS_ROOT;
  const bundledNode = path.join(root, 'node.exe');
  const hasNode = fs.existsSync(bundledNode);
  const rep = (s) => (typeof s === 'string' ? s.split('<HARNESS>').join(root) : s);
  const servers = Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [];
  for (const srv of servers) {
    if (!srv || typeof srv !== 'object' || srv.enabled === false) continue;
    const cmd = rep(srv.command);
    srv.command = hasNode && /(^|[\\/])node(\.exe)?$/i.test(cmd) ? bundledNode : cmd;
    srv.args = Array.isArray(srv.args) ? srv.args.map(rep) : srv.args;
    if (srv.env && typeof srv.env === 'object') {
      for (const k of Object.keys(srv.env)) {
        if (k === 'HARNESS_PYTHON') { delete srv.env[k]; continue; } // bundle: Python нет
        srv.env[k] = rep(srv.env[k]);
      }
    }
  }
  cfg.mcpServers = servers.filter((s) => s && typeof s === 'object' && s.enabled !== false);
  if (cfg.safety && /REPLACE/i.test(String(cfg.safety.workspaceRoot || '')) && workspace) {
    cfg.safety.workspaceRoot = workspace;
  }
  return cfg;
}

/** Минимальная валидация конфига демона (зеркало ключевых проверок cli.js). */
function validateConfig(cfg) {
  const errs = [];
  if (!cfg || typeof cfg !== 'object') return ['конфиг пуст или не является JSON-объектом'];
  const pc = (cfg.providers || {})[cfg.activeProvider];
  if (!cfg.activeProvider) errs.push('activeProvider не задан');
  else if (!pc) errs.push(`провайдер «${cfg.activeProvider}» не найден в providers`);
  if (pc) {
    for (const k of ['baseURL', 'model']) {
      if (!pc[k] || typeof pc[k] !== 'string') errs.push(`providers.${cfg.activeProvider}.${k} отсутствует или не строка`);
    }
  }
  const b = cfg.budget || {};
  for (const k of ['toolResultCapChars', 'keepRecentMessages', 'compactionMargin', 'maxStepsPerTurn']) {
    if (!Number.isFinite(b[k]) || b[k] <= 0) errs.push(`budget.${k} должен быть положительным числом`);
  }
  const ws = cfg.safety && cfg.safety.workspaceRoot;
  if (!ws || typeof ws !== 'string') errs.push('safety.workspaceRoot не задан');
  else if (!path.isAbsolute(ws)) errs.push('safety.workspaceRoot должен быть абсолютным путём');
  return errs;
}

function parseArgs(argv) {
  const out = { port: 0, token: null, workspace: null, config: null, dataDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--token') out.token = argv[++i];
    else if (a === '--workspace') out.workspace = argv[++i];
    else if (a === '--config') out.config = argv[++i];
    else if (a === '--data-dir') out.dataDir = argv[++i];
  }
  return out;
}

/**
 * Этап 5: SQLite-каталоги project-index/project-memory — в DATA_DIR, не в HARNESS_ROOT
 * (в bundle HARNESS_ROOT read-only). Механизм — env HARNESS_TOOLS_CONFIG записи
 * mcpServers: копируем tools-конфиг в DATA_DIR/mcp/tools.config.json и перенаправляем
 * projectIndex.indexDir / projectMemory.storePath (пустые значения в оригинале =
 * дефолт <harness>/data/... — именно его и выносим). Если оригинал нечитаем —
 * минимальный конфиг (пустые allowedRoots = индексирование запрещено, fail-closed)
 * + честный warn. Серверы без HARNESS_TOOLS_CONFIG не трогаем (минимальное вмешательство).
 */
function rewriteMcpDataPaths(cfg, dataDir) {
  if (!dataDir || !cfg || !Array.isArray(cfg.mcpServers)) return;
  const TARGETS = new Set(['project-index', 'project-memory']);
  for (const srv of cfg.mcpServers) {
    if (!srv || typeof srv !== 'object' || !TARGETS.has(srv.name)) continue;
    if (!srv.env || typeof srv.env !== 'object' || typeof srv.env.HARNESS_TOOLS_CONFIG !== 'string') continue;
    try {
      let toolsCfg = {};
      try {
        toolsCfg = JSON.parse(fs.readFileSync(srv.env.HARNESS_TOOLS_CONFIG, 'utf8').replace(/^\uFEFF/, ''));
        if (!toolsCfg || typeof toolsCfg !== 'object' || Array.isArray(toolsCfg)) toolsCfg = {};
      } catch {
        process.stderr.write(`[daemon] tools-конфиг «${srv.name}» нечитаем (${srv.env.HARNESS_TOOLS_CONFIG}) — пишу минимальный (fail-closed: индексирование запрещено)\n`);
      }
      if (!toolsCfg.projectIndex || typeof toolsCfg.projectIndex !== 'object') toolsCfg.projectIndex = {};
      if (!toolsCfg.projectMemory || typeof toolsCfg.projectMemory !== 'object') toolsCfg.projectMemory = {};
      toolsCfg.projectIndex.indexDir = path.join(dataDir, 'data', 'p33-index');
      toolsCfg.projectMemory.storePath = path.join(dataDir, 'data', 'p33-memory', 'memory.sqlite3');
      const dst = path.join(dataDir, 'mcp', 'tools.config.json');
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, JSON.stringify(toolsCfg, null, 2), 'utf8');
      srv.env.HARNESS_TOOLS_CONFIG = dst;
    } catch (e) {
      process.stderr.write(`[daemon] не удалось перенести tools-конфиг «${srv.name}» в data-dir: ${(e && e.message) || e}\n`);
    }
  }
}

/** Прочитать тело запроса с потолком размера. Бросает при превышении/ошибке. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('тело запроса слишком большое'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** JSON-парсер тела (400 при битом JSON / не-объекте). */
async function readJsonBody(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  let obj;
  try {
    obj = JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('битый JSON в теле запроса'), { statusCode: 400 });
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw Object.assign(new Error('тело запроса должно быть JSON-объектом'), { statusCode: 400 });
  }
  return obj;
}

/** Сравнение секретов без рантайм-утечки по времени (длина может отличаться — честный false). */
function secretEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

class Daemon {
  /**
   * @param {object} opts — {port, token, workspace, config}
   */
  constructor(opts) {
    this.opts = opts;
    this.token = opts.token;
    this.mode = 'build'; // этап 4: режим по умолчанию — build (как раньше)
    // Этап 5: DATA_DIR (резолвит main()) и secrets.json (загружается в init()).
    this.dataDir = opts.dataDir || process.cwd();
    this.secrets = { providers: {}, hub: {} };
    this.sessions = new Map();      // sessionId -> {id, loop, sse:Set<res>, running, lastActive}
    this.pendingApprovals = new Map(); // approvalId -> {resolve, timer, name, sessionId}
    this.mcpServers = [];
    this.mcpTools = [];
    this.mcpErrors = [];
    this.mcpStarting = false;       // bootfix: MCP стартует в фоне ПОСЛЕ READY
    this.mcpReady = null;           // bootfix: промис фонового старта MCP (waitMcp)
    this._indexCache = null;        // {t, v} — кэш index_status
    this._shuttingDown = false;
  }

  // ---------- инициализация ----------

  init(cfg) {
    this.cfg = cfg;
    // Этап 5: каталог данных создаём (на случай запуска в обход main-резолва).
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.secrets = this._loadSecrets();
    const ws = path.resolve(this.opts.workspace || cfg.safety.workspaceRoot);
    cfg.safety.workspaceRoot = ws; // рантайм-копия: --workspace приоритетнее конфига
    // Этап 4: в демоне мутации ВСЕГДА через confirm (Reviewing Gate принудительно включён;
    // рантайм-копия конфига, файл на диске не пишется).
    cfg.safety.reviewingGate = true;

    this.providerCfg = cfg.providers[cfg.activeProvider];
    const apiKey = this._resolveApiKeyFor(cfg.activeProvider);
    this.provider = new Provider(this.providerCfg, apiKey);

    this._rebuildWorkspaceParts();

    // Этап 5: телеметрия — очередь pending-errors.jsonl в DATA_DIR/audit (не в коде).
    // Global-хендлеры (installGlobalHandlers) НЕ ставим: жизненным циклом демона
    // управляет sidecar; семантика падения процесса — вне объёма Этапа 5.
    try {
      const tel = initTelemetry(cfg, { version: pkgVersion(), auditDir: this._auditDir() });
      tel.flushPending().catch(() => {});
    } catch (e) {
      process.stderr.write(`[daemon] телеметрия не инициализирована: ${(e && e.message) || e}\n`);
    }
  }

  /** Каталог аудита: DATA_DIR/audit (абсолютный cfg.audit.dir — явный override). */
  _auditDir() {
    const d = this.cfg && this.cfg.audit && this.cfg.audit.dir;
    return d && path.isAbsolute(d) ? d : path.join(this.dataDir, 'audit');
  }

  /** Каталог сессий: DATA_DIR/sessions (абсолютный cfg.session.dir — явный override). */
  _sessionsDir() {
    const d = this.cfg && this.cfg.session && this.cfg.session.dir;
    return d && path.isAbsolute(d) ? d : path.join(this.dataDir, 'sessions');
  }

  // ---------- secrets.json (DATA_DIR): литеральные ключи провайдеров ----------

  _secretsFile() {
    return path.join(this.dataDir, 'secrets.json');
  }

  _loadSecrets() {
    try {
      const s = JSON.parse(fs.readFileSync(this._secretsFile(), 'utf8'));
      if (s && typeof s === 'object' && !Array.isArray(s)) {
        return {
          providers: s.providers && typeof s.providers === 'object' && !Array.isArray(s.providers) ? s.providers : {},
          hub: s.hub && typeof s.hub === 'object' && !Array.isArray(s.hub) ? s.hub : {},
        };
      }
    } catch { /* нет файла / битый JSON — пустые секреты (честный дефолт) */ }
    return { providers: {}, hub: {} };
  }

  _saveSecrets() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this._secretsFile(), JSON.stringify(this.secrets, null, 2), 'utf8');
  }

  /**
   * Эффективный ключ провайдера: env apiKeyEnv → файл-референс (apiKeyFile/apiKeyRef)
   * → литерал cfg.apiKey → secrets.json (DATA_DIR). Ключ не логируется нигде.
   */
  _resolveApiKeyFor(name) {
    const pc = (this.cfg.providers || {})[name] || {};
    const fromEnvOrFile = resolveApiKey(pc, {
      fsRead: (p) => fs.readFileSync(p.startsWith('~') ? path.join(process.env.USERPROFILE || '', p.slice(1)) : p, 'utf8'),
    });
    if (fromEnvOrFile) return fromEnvOrFile;
    const sec = this.secrets.providers && this.secrets.providers[name];
    return typeof sec === 'string' && sec.trim() ? sec : '';
  }

  /** Пересобрать части, зависящие от рабочей папки (tools, store, audit, system prompt). */
  _rebuildWorkspaceParts() {
    const ws = this.cfg.safety.workspaceRoot;
    // Этап 5: sessions/audit — строго в DATA_DIR (не в workspace и не в HARNESS_ROOT).
    this.store = new SessionStore(this._sessionsDir());
    this.audit = new AuditLog(this._auditDir(), { enabled: this.cfg.audit?.enabled !== false });
    this.systemPrompt = buildSystemPrompt(this.cfg, ws);
    this.tools = this._buildTools().concat(this.mcpTools);
  }

  /**
   * Набор тулзов демона (общий для init и connectMcp). ctx.hubCfg/ctx.secrets —
   * ЖИВЫЕ ссылки: POST /api/settings мутирует cfg.hub/secrets на месте, и тулз
   * convert_doc видит обновлённые url/токен без пересборки тулзов.
   */
  _buildTools() {
    return buildTools({
      workspaceRoot: this.cfg.safety.workspaceRoot,
      commandTimeoutMs: this.cfg.safety.commandTimeoutMs,
      commandOutputCapChars: this.cfg.safety.commandOutputCapChars,
      hubCfg: this.cfg.hub,
      secrets: this.secrets,
      toolResultCapChars: this.cfg.budget && this.cfg.budget.toolResultCapChars,
    });
  }

  /**
   * Поднять MCP из config.json. FAIL-OPEN: ошибка подсистемы целиком или отдельного
   * сервера не роняет демон и не блокирует старт (connectMcpServers сам fail-soft
   * по каждому серверу; внешний try/catch — на случай исключения валидатора).
   */
  async connectMcp() {
    try {
      const res = await connectMcpServers(this.cfg, {
        audit: this.audit,
        hubCfg: this.cfg.hub,
        warn: (s) => process.stderr.write(s),
      });
      this.mcpServers = res.servers;
      this.mcpTools = res.tools;
      this.mcpErrors = res.errors;
      // Тулзы MCP должны попасть в схемы: пересобираем набор тулзов демона.
      this.tools = this._buildTools().concat(this.mcpTools);
    } catch (e) {
      this.mcpErrors = [`ошибка MCP-подсистемы: ${(e && e.message) || e}`];
      process.stderr.write(`[daemon] MCP-подсистема не поднялась: ${this.mcpErrors[0]} — демон работает без MCP-тулзов\n`);
    }
  }

  /**
   * bootfix: фоновый старт MCP ПОСЛЕ бинда HTTP-сервера и строки RUI_DAEMON_READY.
   * Демон отвечает на запросы за <1–2 с; пока MCP поднимаются, /api/status отдаёт
   * 'starting' для ещё не поднявшихся серверов, а chat/send ждёт этот промис
   * (connectMcp сам fail-soft и не бросает — ожидание безопасно).
   */
  startMcpBackground() {
    if (this.mcpReady) return this.mcpReady;
    this.mcpStarting = true;
    this.mcpReady = this.connectMcp().finally(() => { this.mcpStarting = false; });
    return this.mcpReady;
  }

  /** bootfix: дождаться фонового старта MCP (chat/send перед запуском хода). */
  async waitMcp() {
    if (!this.mcpReady) return;
    try { await this.mcpReady; } catch { /* fail-open: демон работает без MCP */ }
  }

  // ---------- HTTP ----------

  createServer() {
    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((e) => {
        // Любая необработанная ошибка запроса — честный 500, демон жив.
        if (!res.headersSent) {
          try { this.json(res, 500, { error: String((e && e.message) || e) }); } catch { /* клиент ушёл */ }
        } else {
          try { res.end(); } catch { /* клиент ушёл */ }
        }
      });
    });
    return this.server;
  }

  json(res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  /** Auth: Authorization: Bearer <token> ЛИБО ?token= (query нужен для EventSource). */
  authed(req, u) {
    if (!this.token) return false;
    const h = req.headers.authorization;
    if (typeof h === 'string' && h.startsWith('Bearer ') && secretEqual(h.slice(7).trim(), this.token)) return true;
    const q = u.searchParams.get('token');
    return !!q && secretEqual(q, this.token);
  }

  async handleRequest(req, res) {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;

    // Реверс-прокси на хаб — до auth-гейта /api (у хаба своя авторизация).
    if (p === '/hub' || p.startsWith('/hub/')) return this.proxyHub(req, res, u);

    if (!p.startsWith('/api/')) return this.json(res, 404, { error: 'not found' });
    if (!this.authed(req, u)) return this.json(res, 401, { error: 'unauthorized' });

    if (p === '/api/status' && req.method === 'GET') return this.json(res, 200, await this.status());
    if (p === '/api/settings' && req.method === 'GET') return this.json(res, 200, this.settingsSummary());
    if (p === '/api/settings' && req.method === 'POST') return this.setSettings(req, res);
    if (p === '/api/model' && req.method === 'POST') return this.setModel(req, res);
    if (p === '/api/workspace' && req.method === 'POST') return this.setWorkspace(req, res);
    if (p === '/api/mode' && req.method === 'POST') return this.setMode(req, res);
    if (p === '/api/chat/send' && req.method === 'POST') return this.chatSend(req, res);
    if (p === '/api/chat/stream' && req.method === 'GET') return this.chatStream(req, res, u);
    if (p === '/api/approve' && req.method === 'POST') return this.approve(req, res);
    if (p === '/api/stop' && req.method === 'POST') return this.stop(req, res);
    return this.json(res, 404, { error: `неизвестный эндпоинт: ${req.method} ${p}` });
  }

  // ---------- /api/status ----------

  async status() {
    const mcp = {};
    for (const s of this.mcpServers) {
      // ok — готов; error — упал/ошибка handshake; down — выключен/пропущен/ещё не подключён.
      mcp[s.name] = s.status === 'ready' ? 'ok' : (s.status === 'error' || s.status === 'dead') ? 'error' : 'down';
    }
    // bootfix: пока MCP стартуют в фоне — 'starting' для серверов ещё не в списке.
    if (this.mcpStarting) {
      // cfg.mcpServers — МАССИВ {name, command, ...}; enabled=false не спавнятся.
      for (const entry of (this.cfg && this.cfg.mcpServers) || []) {
        const name = entry && entry.name;
        if (!name || entry.enabled === false) continue;
        if (!(name in mcp)) mcp[name] = 'starting';
      }
    }
    return {
      version: pkgVersion(),
      workspace: this.cfg.safety.workspaceRoot,
      mode: this.mode,
      mcp,
      eyes: this.eyesStatus(),
      index: await this.indexInfo(),
    };
  }

  /** Доступность глазков: наличие скриптов + (для OCR) бинарник tesseract. */
  eyesStatus() {
    const cap = fs.existsSync(path.join(EYES_DIR, 'capture-window.ps1')) ? 'ok' : 'error';
    let ocr = 'error';
    if (fs.existsSync(path.join(EYES_DIR, 'ocr.ps1')) && this.tesseractAvailable()) ocr = 'ok';
    return { screen_capture: cap, screen_ocr: ocr };
  }

  /** Tesseract: PATH + стандартные места установки (зеркало поиска в ocr.ps1). */
  tesseractAvailable() {
    const candidates = [];
    if (process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, 'Tesseract-OCR', 'tesseract.exe'));
    const pf86 = process.env['ProgramFiles(x86)'];
    if (pf86) candidates.push(path.join(pf86, 'Tesseract-OCR', 'tesseract.exe'));
    if (candidates.some((c) => { try { return fs.existsSync(c); } catch { return false; } })) return true;
    for (const d of (process.env.PATH || '').split(path.delimiter)) {
      if (!d) continue;
      try { if (fs.existsSync(path.join(d, 'tesseract.exe'))) return true; } catch { /* нечитаемый каталог */ }
    }
    return false;
  }

  /** Статистика project-index через MCP (fail-open: null при недоступности). Кэш 15 с. */
  async indexInfo() {
    const srv = this.mcpServers.find((s) => s.name === 'project-index');
    if (!srv || srv.status !== 'ready') return null;
    if (this._indexCache && Date.now() - this._indexCache.t < INDEX_CACHE_MS) return this._indexCache.v;
    let timer = null;
    try {
      const text = await Promise.race([
        srv.callTool('index_status', {}),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout index_status')), 10000); }),
      ]);
      let v;
      try { v = JSON.parse(text); } catch { v = String(text).slice(0, 2000); }
      this._indexCache = { t: Date.now(), v };
      return v;
    } catch {
      return null; // fail-open: статус не должен падать из-за индекса
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ---------- /api/workspace ----------

  async setWorkspace(req, res) {
    const body = await readJsonBody(req);
    const p = body.path;
    if (typeof p !== 'string' || !p.trim()) return this.json(res, 400, { error: 'path обязателен (непустая строка)' });
    const abs = path.resolve(p.trim());
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return this.json(res, 400, { error: `путь не существует или не папка: ${abs}` });
    }
    this.cfg.safety.workspaceRoot = abs;
    this._rebuildWorkspaceParts();
    // Сессии старого workspace сбрасываются (история сохранена в store; новые сессии —
    // с новой рабочей папкой). Активные ходы не прерываются принудительно — их тулзы
    // уже захвачены старым набором; документированное ограничение MVP.
    for (const sess of this.sessions.values()) {
      for (const r of sess.sse) { try { r.end(); } catch { /* клиент ушёл */ } }
    }
    this.sessions.clear();
    let reindex = null;
    if (body.reindex === true) {
      reindex = this.reindexBackground(abs);
    }
    this.audit.write({ type: 'workspace_change', workspace: abs, reindex: body.reindex === true });
    return this.json(res, 200, { ok: true, workspace: abs, reindex: body.reindex === true ? 'started' : false });
  }

  /** Переиндексация project-index в фоне (fail-open: ошибка — только warn в stderr). */
  reindexBackground(root) {
    const srv = this.mcpServers.find((s) => s.name === 'project-index');
    if (!srv || srv.status !== 'ready') {
      process.stderr.write(`[daemon] reindex пропущен: project-index недоступен (статус: ${srv ? srv.status : 'нет сервера'})\n`);
      return false;
    }
    srv.callTool('reindex', { root })
      .then((text) => process.stderr.write(`[daemon] reindex готов: ${String(text).slice(0, 300)}\n`))
      .catch((e) => process.stderr.write(`[daemon] reindex не удался: ${String((e && e.message) || e).slice(0, 300)}\n`));
    return true;
  }

  // ---------- /api/mode ----------

  async setMode(req, res) {
    const body = await readJsonBody(req);
    if (body.mode !== 'plan' && body.mode !== 'build') {
      return this.json(res, 400, { error: "mode должен быть 'plan' или 'build'" });
    }
    this.mode = body.mode;
    // Применяем к живым лупам (следующие шаги цикла); новые лупы создаются с этим режимом.
    for (const sess of this.sessions.values()) {
      try { sess.loop.setMode(this.mode); } catch { /* луп без setMode — не критично */ }
    }
    this.audit.write({ type: 'mode_change', mode: this.mode });
    return this.json(res, 200, { ok: true, mode: this.mode });
  }

  // ---------- сессии и ходы ----------

  /** Создать/найти сессию; вернуть {sess, created} или ошибку. */
  getSession(sessionId) {
    if (sessionId) {
      const existing = this.sessions.get(sessionId);
      if (existing) return { sess: existing, created: false };
      // Неизвестный id — пробуем восстановить из store (история переживает рестарт демона).
      const events = this.store.load(sessionId);
      if (!events) return { error: `сессия не найдена: ${sessionId}`, status: 404 };
      const restored = eventsToMessages(events);
      const sess = this._newSession(sessionId, restored.memory, restored.messages);
      return { sess, created: false };
    }
    const id = this.store.newId();
    this.store.create(id);
    return { sess: this._newSession(id, null, []), created: true };
  }

  _newSession(id, memory, history) {
    const sess = { id, loop: null, sse: new Set(), buf: [], running: false, lastActive: Date.now() };
    this.audit.sessionId = id;
    this.audit.write({
      type: 'session_start',
      model: this.providerCfg.model,
      contextWindow: this.providerCfg.contextWindow,
      maxTokens: this.providerCfg.maxTokens,
      resumed: !!history.length,
      gate: true,
      yesMode: false,
      mode: this.mode,
    });
    sess.loop = new AgentLoop({
      provider: this.provider,
      providerCfg: this.providerCfg,
      tools: this.tools,
      store: this.store,
      sessionId: id,
      cfg: this.cfg,
      systemPrompt: this.systemPrompt.text,
      memory,
      history,
      onEvent: (e) => this.handleLoopEvent(sess, e),
      audit: this.audit,
      // Этап 4: confirm → approval_required в SSE + ожидание POST /api/approve (fail-closed).
      confirm: (name, brief) => this.requestApproval(sess, name, brief),
      yesMode: false,
      sampling: null,
      mode: this.mode,
    });
    this.sessions.set(id, sess);
    return sess;
  }

  async chatSend(req, res) {
    // bootfix: если MCP ещё стартуют в фоне — дождаться их (fail-open внутри waitMcp),
    // чтобы ход не запускался без тулзов, которые уже должны быть доступны.
    await this.waitMcp();
    const body = await readJsonBody(req);
    const text = body.text;
    if (typeof text !== 'string' || !text.trim()) return this.json(res, 400, { error: 'text обязателен (непустая строка)' });
    const r = this.getSession(typeof body.sessionId === 'string' ? body.sessionId : null);
    if (r.error) return this.json(res, r.status, { error: r.error });
    const sess = r.sess;
    if (sess.running) return this.json(res, 409, { error: 'ход уже выполняется — дождись done или позови /api/stop' });
    // Ход — в фоне: запрос получает {sessionId} сразу, события идут в SSE.
    this.runTurn(sess, text);
    return this.json(res, 200, { sessionId: sess.id });
  }

  async runTurn(sess, text) {
    sess.running = true;
    sess.lastActive = Date.now();
    try {
      const res = await sess.loop.run(text);
      this.audit.write({ type: 'turn_end', stopReason: res.stopReason, stats: res.stats, textChars: (res.text || '').length });
      this.emit(sess, 'done', { stopReason: res.stopReason });
    } catch (e) {
      const msg = String((e && e.message) || e);
      this.audit.write({ type: 'turn_end', stopReason: 'error', error: msg.slice(0, 300) });
      this.emit(sess, 'error', { message: msg });
    } finally {
      sess.running = false;
      sess.lastActive = Date.now();
    }
  }

  /** События лупа → SSE-контракт (см. докстринг файла). */
  handleLoopEvent(sess, e) {
    if (e.kind === 'budget') {
      this.audit.write({ type: 'budget', promptTokens: e.promptTokens, percent: e.percent, threshold: e.threshold });
    }
    switch (e.kind) {
      case 'delta': this.emit(sess, 'delta', { text: e.text }); break;
      case 'reasoning': this.emit(sess, 'reasoning', { text: e.text }); break;
      case 'tool_start': this.emit(sess, 'tool_start', { name: e.name, id: e.id, args: e.args }); break;
      case 'tool_done': this.emit(sess, 'tool_done', { name: e.name, id: e.id, chars: e.chars, pruned: e.pruned }); break;
      case 'tool_error': this.emit(sess, 'tool_error', { name: e.name, id: e.id, message: e.message }); break;
      case 'budget': this.emit(sess, 'budget', { promptTokens: e.promptTokens, percent: e.percent, threshold: e.threshold }); break;
      // РЕШЕНИЕ: 'stopped' лупа → done {stopReason:'stopped'} (контракт SSE закрыт).
      case 'stopped': this.emit(sess, 'done', { stopReason: 'stopped' }); break;
      case 'error': this.emit(sess, 'error', { message: e.message }); break;
      // gate/compact_start/compact_done/loop_detected — вне контракта, в SSE не шлём.
      default: break;
    }
  }

  emit(sess, kind, payload) {
    const line = `data: ${JSON.stringify({ kind, payload })}\n\n`;
    // Буфер сессии: события пишутся и до первой SSE-подписки (гонка send→subscribe).
    // При подписке буфер реплеится и очищается (MVP: один основной подписчик).
    sess.buf.push(line);
    if (sess.buf.length > 1000) sess.buf.splice(0, sess.buf.length - 1000);
    for (const r of sess.sse) {
      try { r.write(line); } catch { /* клиент отвалился — очистит close-хендлер */ }
    }
  }

  // ---------- SSE ----------

  chatStream(req, res, u) {
    const sessionId = u.searchParams.get('sessionId');
    if (!sessionId) return this.json(res, 400, { error: 'обязателен параметр sessionId' });
    const r = this.getSession(sessionId);
    if (r.error) return this.json(res, r.status, { error: r.error });
    const sess = r.sess;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    sess.sse.add(res);
    // Реплей буфера (события хода, эмитированные до подписки), затем очистка.
    for (const line of sess.buf) {
      try { res.write(line); } catch { /* клиент отвалился */ }
    }
    sess.buf.length = 0;
    // Heartbeat: комментарий каждые 25 с (не событие контракта) — против таймаутов прокси.
    const hb = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { /* клиент ушёл */ }
    }, 25000);
    if (hb.unref) hb.unref();
    const cleanup = () => {
      clearInterval(hb);
      sess.sse.delete(res);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  // ---------- подтверждения (Reviewing Gate → UI) ----------

  requestApproval(sess, name, brief) {
    return new Promise((resolve) => {
      const approvalId = crypto.randomBytes(8).toString('hex');
      // Fail-closed: нет ответа за 120 с — отказ + честное событие (tool_error).
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(approvalId);
        this.emit(sess, 'tool_error', { name, message: `Подтверждение «${name}» не получено за ${APPROVAL_TIMEOUT_MS / 1000} с — отказ (fail-closed)` });
        resolve(false);
      }, APPROVAL_TIMEOUT_MS);
      this.pendingApprovals.set(approvalId, { resolve, timer, name, sessionId: sess.id });
      this.emit(sess, 'approval_required', { approvalId, name, argsBrief: brief });
    });
  }

  async approve(req, res) {
    const body = await readJsonBody(req);
    const approvalId = body.approvalId;
    if (typeof approvalId !== 'string' || !approvalId) return this.json(res, 400, { error: 'approvalId обязателен' });
    const p = this.pendingApprovals.get(approvalId);
    if (!p) return this.json(res, 404, { error: `approval не найден (истёк или уже отвечен): ${approvalId}` });
    this.pendingApprovals.delete(approvalId);
    clearTimeout(p.timer);
    const allow = body.allow === true;
    p.resolve(allow);
    this.audit.write({ type: 'approval', approvalId, tool: p.name, allow });
    return this.json(res, 200, { ok: true, approvalId, allow });
  }

  // ---------- /api/stop ----------

  async stop(req, res) {
    let body = {};
    try { body = await readJsonBody(req); } catch { /* пустое тело допустимо */ }
    const targets = [];
    if (body.sessionId) {
      const sess = this.sessions.get(body.sessionId);
      if (!sess) return this.json(res, 404, { error: `сессия не найдена: ${body.sessionId}` });
      targets.push(sess);
    } else {
      for (const sess of this.sessions.values()) if (sess.running) targets.push(sess);
    }
    let stopped = 0;
    for (const sess of targets) {
      try { if (sess.loop.requestStop()) stopped++; } catch { /* луп без requestStop */ }
    }
    return this.json(res, 200, { ok: true, stopped });
  }

  // ---------- /api/settings и /api/model (Этап 5) ----------

  /**
   * Маскированный хвост ключа для наружу: «sk-***1234» (префикс до дефиса + *** +
   * последние 4 символа). Полный ключ НЕ отдаётся никогда.
   */
  _maskKeyTail(key) {
    const k = String(key || '');
    if (!k) return 'не задан';
    if (k.length <= 8) return '***';
    const m = k.match(/^([A-Za-z][A-Za-z0-9]{1,7})-/);
    return `${m ? m[1] + '-' : ''}***${k.slice(-4)}`;
  }

  /** Пресет-модели провайдера + текущая модель (всегда включена). */
  _modelsFor(name, pc) {
    const set = new Set(PROVIDER_MODEL_PRESETS[name] || []);
    if (pc && pc.model) set.add(pc.model);
    return [...set];
  }

  /** Сводка для GET/POST /api/settings. Ключи НАРУЖУ НЕ ОТДАЮТСЯ — только маскированный хвост. */
  settingsSummary() {
    const cfg = this.cfg;
    const providers = Object.entries(cfg.providers || {}).map(([name, pc]) => {
      const p = pc && typeof pc === 'object' ? pc : {};
      const item = {
        name,
        baseURL: typeof p.baseURL === 'string' ? p.baseURL : '',
        model: typeof p.model === 'string' ? p.model : '',
        models: this._modelsFor(name, p),
        keyStatus: this._maskKeyTail(this._resolveApiKeyFor(name)),
      };
      if (typeof p.displayName === 'string' && p.displayName) item.displayName = p.displayName;
      return item;
    });
    const activePc = (cfg.providers || {})[cfg.activeProvider] || {};
    return {
      providers,
      activeProvider: cfg.activeProvider || null,
      activeModel: typeof activePc.model === 'string' ? activePc.model : null,
      hubUrl: cfg.hub && typeof cfg.hub.url === 'string' ? cfg.hub.url : '',
      hubTokenSet: Boolean(this.secrets.hub && this.secrets.hub.token),
    };
  }

  /**
   * POST /api/settings {provider?, baseURL?, apiKey?, model?, hubUrl?}.
   * Валидация → запись config.json (БЕЗ литерального ключа) + secrets.json (ключ)
   * в DATA_DIR → применение в рантайме БЕЗ перезапуска (мутируем cfg, сбрасываем
   * кэш ключа/клиента провайдера) → обновлённая сводка как GET /api/settings.
   */
  async setSettings(req, res) {
    const body = await readJsonBody(req);
    const cfg = this.cfg;
    const errs = [];
    let pname = null;
    if (body.provider !== undefined) {
      if (typeof body.provider !== 'string' || !body.provider.trim()) errs.push('provider должен быть непустой строкой');
      else pname = body.provider.trim();
    }
    let baseURL = null;
    if (body.baseURL !== undefined) {
      if (typeof body.baseURL !== 'string' || !body.baseURL.trim()) errs.push('baseURL должен быть непустой строкой');
      else {
        baseURL = body.baseURL.trim();
        if (!/^https?:\/\//i.test(baseURL)) errs.push('baseURL должен начинаться с http:// или https://');
      }
    }
    let apiKey = null;
    if (body.apiKey !== undefined) {
      if (typeof body.apiKey !== 'string' || !body.apiKey.trim()) errs.push('apiKey должен быть непустой строкой (или не передавать)');
      else apiKey = body.apiKey;
    }
    let model = null;
    if (body.model !== undefined) {
      if (typeof body.model !== 'string' || !body.model.trim()) errs.push('model должен быть непустой строкой');
      else model = body.model.trim();
    }
    let hubUrl;
    if (body.hubUrl !== undefined) {
      if (typeof body.hubUrl !== 'string') errs.push('hubUrl должен быть строкой');
      else hubUrl = body.hubUrl.trim();
    }
    let hubToken;
    if (body.hubToken !== undefined) {
      if (typeof body.hubToken !== 'string') errs.push('hubToken должен быть строкой');
      else hubToken = body.hubToken.trim();
    }
    if (errs.length) return this.json(res, 400, { error: errs.join('; ') });

    // Целевой провайдер: явный или активный. Новый провайдер — только с baseURL.
    const target = pname || cfg.activeProvider;
    if (!target || !cfg.providers || typeof cfg.providers !== 'object') {
      return this.json(res, 400, { error: 'провайдер не задан и активный отсутствует' });
    }
    const isNew = !cfg.providers[target] || typeof cfg.providers[target] !== 'object';
    if (isNew && !baseURL) {
      return this.json(res, 400, { error: `новый провайдер «${target}» требует baseURL` });
    }
    const changed = [];
    if (isNew) {
      cfg.providers[target] = { baseURL, model: model || '' };
      changed.push('provider_added');
    } else {
      const pc = cfg.providers[target];
      if (baseURL) { pc.baseURL = baseURL; changed.push('baseURL'); }
      if (model) { pc.model = model; changed.push('model'); }
    }
    if (apiKey) {
      // Ключ — ТОЛЬКО в secrets.json (DATA_DIR); в config.json литерал не пишем.
      this.secrets.providers[target] = apiKey;
      this._saveSecrets();
      changed.push('apiKey');
    }
    if (hubUrl !== undefined) {
      if (!cfg.hub || typeof cfg.hub !== 'object') cfg.hub = {};
      cfg.hub.url = hubUrl;
      changed.push('hubUrl');
    }
    if (hubToken) {
      // Токен хаба — как ключи провайдеров: ТОЛЬКО secrets.json (DATA_DIR), не config.json.
      if (!this.secrets.hub || typeof this.secrets.hub !== 'object') this.secrets.hub = {};
      this.secrets.hub.token = hubToken;
      this._saveSecrets();
      changed.push('hubToken');
    }
    // Рантайм БЕЗ перезапуска: активный провайдер — мутируем Provider на месте
    // (applyProviderUpdate — сброс ключа/клиента) и обновляем providerCfg живых лупов.
    if (target === cfg.activeProvider) this._rebuildActiveProvider();
    this._persistConfig();
    // Аудит: имена изменённых полей, БЕЗ значений (ключ не логируем).
    this.audit.write({ type: 'settings_change', provider: target, fields: changed });
    return this.json(res, 200, this.settingsSummary());
  }

  /**
   * POST /api/model {provider, model}: переключение активной модели посреди чата.
   * Модель живёт в cfg.providers[p].model (её читают Provider и лупы); мутируем
   * in-memory, персистим в DATA_DIR/config.json, рантайм — без перезапуска.
   */
  async setModel(req, res) {
    const body = await readJsonBody(req);
    const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!provider) return this.json(res, 400, { error: 'provider обязателен (непустая строка)' });
    if (!model) return this.json(res, 400, { error: 'model обязателен (непустая строка)' });
    const pc = (this.cfg.providers || {})[provider];
    if (!pc || typeof pc !== 'object') return this.json(res, 400, { error: `провайдер не найден в конфиге: ${provider}` });
    this.cfg.activeProvider = provider;
    pc.model = model;
    this._rebuildActiveProvider();
    this._persistConfig();
    this.audit.write({ type: 'model_change', provider, model });
    return this.json(res, 200, { ok: true, activeProvider: provider, activeModel: model });
  }

  /**
   * Этап 5: применить активного провайдера к рантайму БЕЗ перезапуска: мутируем
   * существующий Provider (applyProviderUpdate — сброс ключа/клиента) и обновляем
   * providerCfg-ссылки живых лупов (они держат прямые ссылки на объекты).
   */
  _rebuildActiveProvider() {
    this.providerCfg = this.cfg.providers[this.cfg.activeProvider];
    applyProviderUpdate(this.provider, this.providerCfg, this._resolveApiKeyFor(this.cfg.activeProvider));
    for (const sess of this.sessions.values()) {
      try { sess.loop.providerCfg = this.providerCfg; } catch { /* луп без providerCfg — не критично */ }
    }
  }

  /** Персист in-memory cfg в DATA_DIR/config.json — БЕЗ литерального ключа провайдеров. */
  _persistConfig() {
    const out = JSON.parse(JSON.stringify(this.cfg));
    for (const p of Object.values(out.providers || {})) {
      if (p && typeof p === 'object') delete p.apiKey;
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(path.join(this.dataDir, 'config.json'), JSON.stringify(out, null, 2), 'utf8');
  }

  // ---------- реверс-прокси /hub/* ----------

  async proxyHub(req, res, u) {
    const hubUrl = this.cfg.hub && this.cfg.hub.url;
    if (!hubUrl || typeof hubUrl !== 'string') return this.json(res, 502, { error: 'hub unreachable' });
    // Интеграция (lead): хаб авторизует СВОИМ токеном (sessions.token_hash), токен
    // демона ему не подходит. Подменяем Authorization на hub.token (cfg или secrets);
    // нет токена — честный 503, не 401 от хаба.
    const hubToken = String(
      (this.cfg.hub && this.cfg.hub.token) || (this.secrets.hub && this.secrets.hub.token) || '',
    ).trim();
    if (!hubToken) return this.json(res, 503, { error: 'hub token not configured' });
    const target = String(hubUrl).replace(/\/+$/, '') + u.pathname + u.search;
    const headers = {};
    headers['Authorization'] = `Bearer ${hubToken}`;
    if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        body = await readBody(req);
      } catch (e) {
        return this.json(res, 400, { error: String((e && e.message) || e) });
      }
      if (body.length) headers['Content-Length'] = String(body.length);
    }
    try {
      const r = await fetch(target, {
        method: req.method,
        headers,
        body: body && body.length ? body : undefined,
        signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
      });
      const buf = Buffer.from(await r.arrayBuffer());
      const outHeaders = { 'Content-Length': buf.length };
      const ct = r.headers.get('content-type');
      if (ct) outHeaders['Content-Type'] = ct;
      res.writeHead(r.status, outHeaders);
      res.end(buf);
    } catch {
      // FAIL-OPEN: хаб недоступен — честный 502, демон продолжает работать.
      this.json(res, 502, { error: 'hub unreachable' });
    }
  }

  // ---------- завершение ----------

  async shutdown() {
    if (this._shuttingDown) return;
    this._shuttingDown = true;
    // Висящие подтверждения — закрываем отказом (fail-closed), чтобы ходы не висели.
    for (const [, p] of this.pendingApprovals) {
      clearTimeout(p.timer);
      try { p.resolve(false); } catch { /* уже разрешён */ }
    }
    this.pendingApprovals.clear();
    for (const s of this.mcpServers) {
      try { await s.close(); } catch { /* best-effort */ }
    }
    await new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      // Жёсткий дедлайн: зависшие SSE-клиенты не должны блокировать выход вечно.
      const t = setTimeout(() => { try { this.server.closeAll?.(); } catch { /* нет closeAll */ } resolve(); }, 2000);
      if (t.unref) t.unref();
    });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.token || typeof opts.token !== 'string' || !opts.token.trim()) {
    console.error('✗ --token обязателен (секрет API демона)');
    process.exit(1);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    console.error('✗ --port должен быть целым 0..65535 (0 — случайный свободный)');
    process.exit(1);
  }

  // Этап 5: DATA_DIR — все ИЗМЕНЯЕМЫЕ артефакты демона (config.json, secrets.json,
  // sessions/, audit/, очередь телеметрии, SQLite-каталоги project-index/memory).
  // Фолбэк — process.cwd() (dev-запуск без --data-dir). Каталог создаём.
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : process.cwd();
  fs.mkdirSync(dataDir, { recursive: true });
  opts.dataDir = dataDir;

  // Первый запуск: нет DATA_DIR/config.json — копируем шаблон из HARNESS_ROOT
  // (код остаётся read-only; изменяемая копия живёт в DATA_DIR). Явный --config
  // приоритетнее: его не копируем и не перезаписываем.
  const cfgPath = opts.config ? path.resolve(opts.config) : path.join(dataDir, 'config.json');
  if (!opts.config && !fs.existsSync(cfgPath)) {
    const tpl = path.join(HARNESS_ROOT, 'config.template.json');
    if (fs.existsSync(tpl)) {
      fs.copyFileSync(tpl, cfgPath);
      console.error(`[config] первый запуск: скопирован config.template.json → ${cfgPath}`);
    }
  }

  let cfg;
  try {
    cfg = bundleRewrite(loadConfig(cfgPath), opts.workspace);
    // Этап 5: SQLite-каталоги project-index/project-memory — в DATA_DIR (не в HARNESS_ROOT).
    rewriteMcpDataPaths(cfg, dataDir);
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }
  const cfgErrors = validateConfig(cfg);
  if (cfgErrors.length) {
    console.error('✗ Конфиг не прошёл валидацию:');
    for (const err of cfgErrors) console.error(`  - ${err}`);
    process.exit(1);
  }

  const daemon = new Daemon(opts);
  daemon.init(cfg);

  const server = daemon.createServer();
  server.listen(opts.port, '127.0.0.1', () => {
    const port = server.address().port;
    // РОВНО ОДНА строка в stdout — машиночитаемый контракт для лаунчера панели.
    process.stdout.write(`RUI_DAEMON_READY ${JSON.stringify({ port, pid: process.pid })}\n`);
    // bootfix: MCP поднимаем в фоне ПОСЛЕ READY — демон отвечает сразу; /api/status
    // показывает 'starting' до готовности серверов, chat/send ждёт промис.
    daemon.startMcpBackground();
  });
  server.on('error', (e) => {
    console.error(`✗ HTTP-сервер не поднялся: ${e.message}`);
    process.exit(1);
  });

  const bye = async () => {
    await daemon.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

main().catch((e) => {
  console.error(`✗ Фатальная ошибка демона: ${(e && e.message) || e}`);
  process.exit(1);
});
