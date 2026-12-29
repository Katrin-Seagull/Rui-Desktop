#!/usr/bin/env node
// cli.js — точка входа: REPL-чат и одноразовые вопросы (версия — в package.json)
// Запуск: node harness/src/cli.js [-m "..."] [-s ID] [--config путь] [--yes] [--no-stream] [-q]

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { Provider, resolveApiKey } from './provider.js';
import { buildTools } from './tools.js';
import { SessionStore, eventsToMessages } from './session.js';
import { buildSystemPrompt } from './system.js';
import { AgentLoop } from './loop.js';
import { AuditLog } from './audit.js';
import { hubStartup, pushSessionEnd, sessionEndMetrics, resolveLlmSettings, applyProviderOverrides, ensureHubTunnel } from './hub.js';
import { connectMcpServers, validateMcpConfig } from './mcp.js';
// P3.5: хранилища индекса/памяти для команды `status` (zero-deps библиотека scripts/tools,
// те же openIndexStore/openMemoryStore, что у MCP-серверов project_index/project_memory).
import { loadToolsConfig, openIndexStore, openMemoryStore } from '../scripts/tools/p33-lib.mjs';
// Этап 1: автоматический сбор клиентских ошибок (строго fail-open).
import { initTelemetry, installGlobalHandlers, telemetryBreadcrumb, telemetryReport } from './telemetry.js';
// Автообновление с хаба (строго fail-open: проверка/применение не роняют харнесс).
import { checkForUpdate, applyUpdate } from './updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// P3.5b (SEA): в single-exe-сборке исходники распакованы во временный каталог, а конфиг/данные
// живут в настоящем каталоге харнесса — его путь ставит SEA-загрузчик в RUI_SEA_ROOT
// (env RUI_HARNESS_DIR или каталог исполняемого файла). В source-режиме переменная не задана —
// поведение прежнее (__dirname-относительный корень).
const HARNESS_ROOT = process.env.RUI_SEA_ROOT
  ? path.resolve(process.env.RUI_SEA_ROOT)
  : path.resolve(__dirname, '..');
// Версия: source-режим — package.json рядом с корнем; SEA — package.json как asset внутри
// исполняемого файла (sea.getAsset); в крайнем случае — честный дефолт, не краш.
let PKG;
try {
  PKG = JSON.parse(fs.readFileSync(path.join(HARNESS_ROOT, 'package.json'), 'utf8')); // единый источник версии
  } catch {
    try {
      const { getAsset } = await import('node:sea');
      PKG = JSON.parse(getAsset('package.json', 'utf8'));
    } catch {
      // Этап 1: в SEA без asset package.json версия берётся из build-info.json рядом с корнем.
      try {
        const bi = JSON.parse(fs.readFileSync(path.join(HARNESS_ROOT, 'build-info.json'), 'utf8'));
        PKG = { version: bi.harnessVersion || '0.0.0' };
      } catch {
        PKG = { version: '0.0.0' };
      }
    }
  }

function loadConfig(configPath) {
  const p = configPath ? path.resolve(configPath) : path.join(HARNESS_ROOT, 'config.json');
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    throw new Error(`не удалось прочитать конфиг ${p}: ${e.message}`);
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`битый JSON в конфиге ${p}: ${e.message}`);
  }
}

/**
 * Валидация конфига до первого обращения к файлам/сети: внячные ошибки вместо
 * стек-трейсов (enterprise-аудит 25.12: битый workspaceRoot давал TypeError).
 * Возвращает список ошибок (пустой = всё ок).
 */
function validateConfig(cfg) {
  const errs = [];
  if (!cfg || typeof cfg !== 'object') return ['конфиг пуст или не является JSON-объектом'];
  const providers = cfg.providers || {};
  const pc = providers[cfg.activeProvider];
  if (!cfg.activeProvider) errs.push('activeProvider не задан');
  else if (!pc) errs.push(`провайдер «${cfg.activeProvider}» не найден в providers`);
  if (pc) {
    for (const k of ['baseURL', 'model']) {
      if (!pc[k] || typeof pc[k] !== 'string') errs.push(`providers.${cfg.activeProvider}.${k} отсутствует или не строка`);
    }
    for (const k of ['contextWindow', 'maxTokens']) {
      const v = pc[k];
      if (!Number.isFinite(v) || v <= 0) errs.push(`providers.${cfg.activeProvider}.${k} должен быть положительным числом (получено ${JSON.stringify(v)})`);
    }
    if (Number.isFinite(pc.contextWindow) && Number.isFinite(pc.maxTokens) && pc.maxTokens >= pc.contextWindow) {
      errs.push(`maxTokens (${pc.maxTokens}) должен быть строго меньше contextWindow (${pc.contextWindow})`);
    }
  }
  const b = cfg.budget || {};
  for (const k of ['toolResultCapChars', 'keepRecentMessages', 'compactionMargin', 'maxStepsPerTurn']) {
    if (!Number.isFinite(b[k]) || b[k] <= 0) errs.push(`budget.${k} должен быть положительным числом (получено ${JSON.stringify(b[k])})`);
  }
  const ws = cfg.safety && cfg.safety.workspaceRoot;
  if (!ws || typeof ws !== 'string') {
    errs.push('safety.workspaceRoot не задан');
  } else if (!path.isAbsolute(ws)) {
    errs.push(`safety.workspaceRoot должен быть абсолютным путём (получено ${ws})`);
  } else if (/REPLACE|PLACEHOLDER|CHANGE_ME/i.test(ws)) {
    errs.push(`safety.workspaceRoot — плейсхолдер (${ws}): скопируй config.template.json в config.json и укажи реальную рабочую папку`);
  } else if (!fs.existsSync(ws)) {
    errs.push(`safety.workspaceRoot не существует на диске: ${ws}`);
  }
  if (cfg.systemSources !== undefined && !Array.isArray(cfg.systemSources)) {
    errs.push('systemSources должен быть массивом');
  }
  // P3.1: MCP-серверы — битый конфиг должен давать честную ошибку CLI, а не краш рантайма.
  errs.push(...validateMcpConfig(cfg).errors);
  return errs;
}

function expandHome(p) {
  if (!p) return p;
  return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

function parseArgs(argv) {
  const out = { message: null, session: null, newSession: false, noStream: false, quiet: false, config: null, yes: false, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--message' || a === '-m') out.message = argv[++i];
    else if (a === '--session' || a === '-s') out.session = argv[++i];
    else if (a === '--config' || a === '-c') out.config = argv[++i];
    else if (a === '--yes' || a === '-y') out.yes = true;
    else if (a === '--new') out.newSession = true;
    else if (a === '--no-stream') out.noStream = true;
    else if (a === '--quiet' || a === '-q') out.quiet = true;
    else if (a === '--help' || a === '-h') out.help = true;
    // P3.5: позиционные аргументы — подкоманды sidecar'а (status/reindex/memory-list).
    // Значения флагов (-m/-s/-c) съедаются выше, сюда не попадают.
    else if (!a.startsWith('-')) out.positional.push(a);
  }
  return out;
}

class HarnessApp {
  constructor(cfg, opts = {}) {
    this.cfg = cfg;
    this.opts = opts;
    this.sampling = opts.sampling || null; // A3(b): разрешённые sampling-параметры с хаба (или null)
    this.providerCfg = cfg.providers[cfg.activeProvider];
    if (!this.providerCfg) throw new Error(`Провайдер «${cfg.activeProvider}» не найден в конфиге`);

    const apiKey = resolveApiKey(this.providerCfg, {
      fsRead: (p) => fs.readFileSync(expandHome(p), 'utf8'),
    });
    if (!apiKey) {
      console.error(`[!] Ключ провайдера не найден (env ${this.providerCfg.apiKeyEnv || '—'} / ${this.providerCfg.apiKeyFile || '—'}).`);
      console.error('    Гейтвей вернёт 401. Задай LOCAL_API_KEY в окружении или проверь ~/.dsh/.credentials.yaml.');
    }
    this.provider = new Provider(this.providerCfg, apiKey);
    if (opts.noStream) this.provider.defaultStream = false;

    this.store = new SessionStore(path.resolve(cfg.safety.workspaceRoot, expandHome(cfg.session.dir)));
    this.audit = new AuditLog(
      path.resolve(cfg.safety.workspaceRoot, expandHome(cfg.audit?.dir || 'harness/audit')),
      { enabled: cfg.audit?.enabled !== false },
    );
    this.confirmFn = null; // ставит REPL: async (name, argsBrief) => boolean
    this.gateOn = !!(cfg.safety && cfg.safety.reviewingGate);
    this.lastTurnSawDelta = false; // был ли стрим в текущем ходу (для финального текста)
    this.mcpServers = []; // P3.1: подключённые MCP-серверы (ставит connectMcp)
    this.mcpTools = [];   // P3.1: их тулзы в формате лупа (mcp__<name>__<tool>)

    this.systemPrompt = buildSystemPrompt(cfg, cfg.safety.workspaceRoot);
    if (!opts.quiet) {
      console.log(`[system] ${this.systemPrompt.text.length} симв. (~${this.systemPrompt.tokens} ток.), источники:`);
      for (const s of this.systemPrompt.sources) {
        console.log(`  - ${s.label}: ${s.included ? (s.truncated ? `включён с обрезкой (${s.chars} симв.)` : `включён (${s.chars} симв.)`) : `пропущен (${s.reason})`}`);
      }
      console.log(`[audit] журнал: ${path.relative(process.cwd(), this.audit.file)}${this.audit.enabled ? '' : ' (отключён конфигом)'}`);
      console.log(`[gate] Reviewing Gate: ${this.gateOn ? (opts.yes ? 'ВКЛ, но --yes — подтверждения пропускаются' : 'ВКЛ (write/edit/pwsh — с подтверждением y/N)') : 'выключен (safety.reviewingGate=false)'}`);
    }
  }

  /**
   * P3.1: подключить MCP-серверы из конфига (mcpServers) и собрать их тулзы.
   * Вызывается ДО openSession (тулзы должны попасть в схемы модели). Fail-soft:
   * сервер не поднялся — warn и работа без его тулз, луп не падает.
   */
  async connectMcp() {
    const res = await connectMcpServers(this.cfg, {
      audit: this.audit,
      hubCfg: this.cfg.hub,
      warn: (s) => { if (!this.opts.quiet) process.stderr.write(s); },
    });
    this.mcpServers = res.servers;
    this.mcpTools = res.tools;
    if (!this.opts.quiet) {
      const ready = res.servers.filter((s) => s.status === 'ready').length;
      const skipped = res.servers.filter((s) => s.status === 'skipped').length;
      const disabled = res.servers.filter((s) => s.status === 'disabled').length;
      console.log(`[mcp] серверов: ${ready} готово${skipped ? `, ${skipped} пропущено (лимит)` : ''}${disabled ? `, ${disabled} выключено` : ''}; тулз: ${res.tools.length}${res.errors.length ? `, ошибок: ${res.errors.length}` : ''}`);
      for (const e of res.errors) console.error(`  [mcp] ${e}`);
    }
    return res;
  }

  /** P3.1: закрыть все MCP-серверы (убить дочерние процессы). Вызывается при завершении. */
  async closeMcp() {
    for (const s of this.mcpServers) {
      try { await s.close(); } catch { /* best-effort */ }
    }
    this.mcpServers = [];
    this.mcpTools = [];
  }

  /** Создать или возобновить сессию, вернуть AgentLoop. */
  openSession(sessionId) {
    let memory = null;
    let history = [];
    let id = sessionId;
    if (id) {
      const events = this.store.load(id);
      if (events) {
        const restored = eventsToMessages(events);
        memory = restored.memory;
        history = restored.messages;
        if (!this.opts.quiet) console.log(`[session] возобновлена ${id}: ${history.length} сообщений${memory ? ', память компакции есть' : ''}`);
      } else {
        if (!this.opts.quiet) console.error(`[session] сессия ${id} не найдена — создаю новую`);
        id = null;
      }
    }
    if (!id) {
      id = this.store.newId();
      this.store.create(id);
      if (!this.opts.quiet) console.log(`[session] новая сессия: ${id}`);
    }
    this.sessionId = id;
    this.audit.sessionId = id;
    this.audit.write({
      type: 'session_start',
      model: this.providerCfg.model,
      contextWindow: this.providerCfg.contextWindow,
      maxTokens: this.providerCfg.maxTokens,
      resumed: !!sessionId && history.length > 0,
      gate: this.gateOn,
      yesMode: !!this.opts.yes,
      sampling: this.sampling || undefined, // A3(b): эффективные sampling-параметры (с хаба или дефолты)
    });
    const loop = new AgentLoop({
      provider: this.provider,
      providerCfg: this.providerCfg,
      tools: buildTools({
        workspaceRoot: this.cfg.safety.workspaceRoot,
        commandTimeoutMs: this.cfg.safety.commandTimeoutMs,
        commandOutputCapChars: this.cfg.safety.commandOutputCapChars,
      }).concat(this.mcpTools), // P3.1: тулзы MCP-серверов (mcp__<name>__<tool>)
      store: this.store,
      sessionId: id,
      cfg: this.cfg,
      systemPrompt: this.systemPrompt.text,
      memory,
      history,
      onEvent: (e) => this.handleEvent(e),
      audit: this.audit,
      // колбэк подтверждения передаём ТОЛЬКО если он реально есть (REPL): иначе луп
      // пишет «no(confirm)» вместо честного «no(no-confirm-callback)» в one-shot
      confirm: this.confirmFn ? (name, brief) => this.confirmFn(name, brief) : undefined,
      yesMode: !!this.opts.yes,
      sampling: this.sampling, // A3(b): sampling с хаба → аргументы вызовов модели (loop.js)
    });
    return loop;
  }

  handleEvent(e) {
    // Бюджет-события логируем ВСЕГДА (даже в -q): аудит не должен зависеть от режима вывода.
    if (e.kind === 'budget') {
      this.audit.write({ type: 'budget', promptTokens: e.promptTokens, percent: e.percent, threshold: e.threshold });
    }
    if (this.opts.quiet) return;
    switch (e.kind) {
      case 'delta':
        // В one-shot дельты глушим (suppressDeltas): финальный текст печатается один раз в askOnce.
        if (!this.opts.suppressDeltas) {
          this.lastTurnSawDelta = true;
          process.stdout.write(e.text);
        }
        break;
      case 'gate':
        // Имя+аргументы уже показаны промоптом confirmFn (или tool_start'ом при --yes) —
        // здесь только имя и решение, без дублирования аргументов (находка N3 раунда 2).
        process.stdout.write(`\n  [гейт] ${e.name} → ${e.decision}\n`);
        break;
      case 'tool_start': {
        const brief = JSON.stringify(e.args).slice(0, 120);
        process.stdout.write(`\n  🔧 ${e.name} ${brief}\n`);
        break;
      }
      case 'tool_done':
        process.stdout.write(`  ↳ ${e.name}: ${e.chars} симв.${e.pruned ? ' (порезано)' : ''}\n`);
        break;
      case 'tool_error':
        process.stdout.write(`  ✗ ${e.message}\n`);
        break;
      case 'compact_start':
        process.stdout.write(`\n  [компакция] суммирую ${e.dropped} старых сообщений, сохраняю ${e.keep}…\n`);
        break;
      case 'compact_done':
        process.stdout.write(`  [компакция] готово, сводка ~${e.summaryTokens} ток.\n`);
        break;
      case 'budget':
        process.stdout.write(`  [бюджет] prompt ~${e.promptTokens} ток. (${e.percent}% окна, порог компакции ${e.threshold})\n`);
        break;
      case 'loop_detected':
        process.stdout.write(`\n  ⚠ ${e.message}\n`);
        break;
      case 'error':
        process.stdout.write(`\n  ✗ ${e.message}\n`);
        break;
    }
  }
}

// ---------- P3.5: команды sidecar'а (панель «Руки» Rui-Desktop) ----------
//
// Решение (задокументировано в отчёте): one-shot CLI-процесс на каждый запрос UI,
// а не REPL с newline-протоколом. Причины: (1) stdout REPL — человеческий (баннер,
// промпты, гейт-вопросы), строгий JSON-протокол потребовал бы менять контракт REPL;
// (2) one-shot-процесс изолирован: зависание/краш не роняет панель, MCP-серверы не
// остаются сиротами после выхода приложения; (3) status — read-only: без сессий,
// без хаба, без LLM-вызовов и без записей в аудит. Цена: MCP-серверы не держатся
// «тёплыми» между запросами (каждый status платит коннект ~1–3 с) — для локальной
// панели приемлемо. Все три команды пишут ровно одну строку JSON в stdout;
// предупреждения — только в stderr.

/** Прочитать все события аудита (JSONL) из каталога журнала (best-effort: без крашей). */
function readAuditEvents(cfg) {
  const events = [];
  try {
    const ws = (cfg && cfg.safety && cfg.safety.workspaceRoot) || HARNESS_ROOT;
    const dir = path.resolve(ws, expandHome((cfg && cfg.audit && cfg.audit.dir) || 'harness/audit'));
    if (!fs.existsSync(dir)) return events;
    const files = fs.readdirSync(dir).filter((f) => /^audit-\d{8}\.jsonl$/.test(f)).sort();
    for (const f of files) {
      let lines;
      try { lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n'); } catch { continue; }
      for (const l of lines) {
        const t = l.trim();
        if (!t) continue;
        try { events.push(JSON.parse(t)); } catch { /* битая строка — пропускаем */ }
      }
    }
  } catch { /* аудит недоступен — status честно отдаёт нули */ }
  return events;
}

/** Леджер из аудита: сумма turn_end-статистики (regex по строке UsageLedger.report()). */
function ledgerFromAudit(events) {
  const out = { promptTokens: 0, completionTokens: 0, calls: 0 };
  const re = /prompt=(\d+)\s+completion=(\d+)\s+\((\d+)\s+выз/;
  for (const e of events) {
    if (!e || e.type !== 'turn_end' || typeof e.stats !== 'string') continue;
    const m = re.exec(e.stats);
    if (m) {
      out.promptTokens += Number(m[1]);
      out.completionTokens += Number(m[2]);
      out.calls += Number(m[3]);
    }
  }
  return out;
}

/** Каталог индексов проекта (projectIndex.indexDir из tools.config.json или дефолт). */
function indexDirOf() {
  const toolsCfg = loadToolsConfig();
  const pic = toolsCfg.projectIndex || {};
  return pic.indexDir && String(pic.indexDir).trim()
    ? path.resolve(String(pic.indexDir).trim())
    : path.join(HARNESS_ROOT, 'data', 'p33-index');
}

/** Файлы индексов в каталоге (отсортированные; .sqlite3 или .json — JSON-fallback). */
function listIndexFiles(indexDir) {
  if (!fs.existsSync(indexDir)) return [];
  return fs.readdirSync(indexDir).filter((f) => /\.(sqlite3|json)$/.test(f)).sort();
}

/**
 * Информация об индексе: по файлу на каждый root (read-only).
 * @returns {Promise<{roots: Array}|null>} null — индекса нет/недочтитыв (честно).
 */
async function collectIndexInfo() {
  try {
    const indexDir = indexDirOf();
    const files = listIndexFiles(indexDir);
    if (!files.length) return null;
    const roots = [];
    for (const f of files) {
      const full = path.join(indexDir, f);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      const base = {
        sizeKb: Math.round((st.size / 1024) * 10) / 10,
        mtime: new Date(st.mtimeMs).toISOString(),
      };
      let store = null;
      try {
        store = await openIndexStore(full);
        const counts = store.counts();
        roots.push({
          root: store.getMeta('root') || null,
          files: counts.files,
          chunks: counts.chunks,
          builtAt: Number(store.getMeta('built_at') || 0) || null,
          backend: store.backend,
          ...base,
        });
      } catch {
        // Нечитаемый файл индекса — честная запись с ошибкой, а не тихий пропуск.
        roots.push({ root: null, files: 0, chunks: 0, builtAt: null, backend: null, error: 'индекс не читается', ...base });
      } finally {
        if (store) { try { store.close(); } catch { /* best-effort */ } }
      }
    }
    return roots.length ? { roots } : null;
  } catch {
    return null; // tools.config/каталог недоступны — честно null
  }
}

/** Корни с существующими файлами индекса (meta 'root'; для reindex без аргумента). */
async function existingIndexRoots() {
  try {
    const roots = [];
    for (const f of listIndexFiles(indexDirOf())) {
      let store = null;
      try {
        store = await openIndexStore(path.join(indexDirOf(), f));
        const r = store.getMeta('root');
        if (r) roots.push(r);
      } catch { /* нечитаемый — пропускаем */ }
      finally { if (store) { try { store.close(); } catch { /* best-effort */ } } }
    }
    return roots;
  } catch {
    return [];
  }
}

/**
 * Информация о памяти: число фактов (read-only: файл должен существовать,
 * иначе честный null — не создаём пустое хранилище ради статуса).
 */
async function collectMemoryInfo() {
  try {
    const toolsCfg = loadToolsConfig();
    const pmc = toolsCfg.projectMemory || {};
    const storePath = pmc.storePath && String(pmc.storePath).trim()
      ? path.resolve(String(pmc.storePath).trim())
      : path.join(HARNESS_ROOT, 'data', 'p33-memory', 'memory.sqlite3');
    if (!fs.existsSync(storePath)) return null;
    const store = await openMemoryStore(storePath);
    try {
      return { facts: store.count() };
    } finally {
      try { store.close(); } catch { /* best-effort */ }
    }
  } catch {
    return null;
  }
}

/** safety-gate из аудита: общее число решений + последние (для панели «Руки»). */
function safetyFromAudit(events) {
  const gates = events.filter((e) => e && e.type === 'safety_gate');
  const recent = gates.slice(-5).map((g) => ({
    t: g.t || null,
    name: g.tool || null,
    server: g.server || null,
    decision: g.decision || null,
    source: g.source || null,
  }));
  return { gateCount: gates.length, recent };
}

/** Найти запись mcpServers по имени скрипта в args/command (напр. project_index.mjs). */
function findMcpServerByScript(cfg, scriptName) {
  const list = Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [];
  const norm = (s) => String(s).replace(/\\/g, '/');
  // P3.5b: SEA-записи — command=exe-артефакт, args=['--mcp-serve', '<имя>'];
  // имена через дефис (project-index ↔ project_index.mjs). Source-режим
  // (node + scripts/tools/project_index.mjs) матчится прежними условиями.
  const seaName = scriptName.replace(/\.mjs$/, '').replace(/_/g, '-');
  return list.find((s) => s && typeof s === 'object'
    && ((Array.isArray(s.args) && s.args.some((a) => typeof a === 'string' && norm(a).endsWith('/' + scriptName)))
      || (typeof s.command === 'string' && norm(s.command).endsWith('/' + scriptName))
      || (Array.isArray(s.args) && s.args.includes('--mcp-serve')
        && s.args[s.args.indexOf('--mcp-serve') + 1] === seaName))) || null;
}

/** Загрузить конфиг для sidecar-команд: битый/отсутствующий → exit 1 с честным текстом. */
function loadConfigForSidecar(opts) {
  const cfgPath = opts.config ? path.resolve(opts.config) : path.join(HARNESS_ROOT, 'config.json');
  let cfg;
  try {
    cfg = loadConfig(cfgPath);
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    console.error(`✗ Конфиг ${cfgPath} — не JSON-объект`);
    process.exit(1);
  }
  return { cfg, cfgPath };
}

/**
 * P3.5: `status` — one-shot-диагностика для панели «Руки» (Rui-Desktop sidecar).
 * stdout: одна строка JSON; stderr: только предупреждения. Без TTY-зависимостей:
 * нет REPL, сессий, хаба, LLM-вызовов и записей в аудит. Битый/отсутствующий конфиг
 * → exit 1 с честным текстом; пустой конфиг ({}) → валидный JSON с нулями.
 */
async function runStatusMode(opts) {
  const { cfg, cfgPath } = loadConfigForSidecar(opts);
  // Валидация конфига — только диагностика: не выходим, честно репортим в JSON.
  const configErrors = validateConfig(cfg);

  // MCP-серверы: fail-soft коннект (без аудита и хаба) — status read-only.
  let mcpServers = [];
  let mcpErrors = [];
  let toolsTotal = 0;
  let res = null;
  try {
    res = await connectMcpServers(cfg, { warn: () => {} });
    mcpErrors = res.errors;
    mcpServers = res.servers.map((s) => {
      const item = { name: s.name, status: s.status, tools: Array.isArray(s.tools) ? s.tools.length : 0 };
      if (s.status === 'error' || s.status === 'dead') {
        const detail = s._exitDetail || res.errors.find((e) => String(e).includes(`«${s.name}»`)) || 'сервер не подключён';
        item.error = String(detail).slice(0, 300);
      }
      return item;
    });
    toolsTotal = res.tools.length;
  } catch (e) {
    mcpErrors = [`ошибка MCP-подсистемы: ${(e && e.message) || e}`];
  }
  if (res) {
    for (const s of res.servers) { try { await s.close(); } catch { /* best-effort */ } }
  }

  const events = readAuditEvents(cfg);
  const out = {
    version: PKG.version,
    config: { path: cfgPath, errors: configErrors },
    mcpServers,
    toolsTotal,
    mcpErrors,
    index: await collectIndexInfo(),
    memory: await collectMemoryInfo(),
    ledger: ledgerFromAudit(events),
    meter: { enabled: !(cfg.meter && cfg.meter.enabled === false) },
    safety: safetyFromAudit(events),
  };
  process.stdout.write(JSON.stringify(out) + '\n');
}

/**
 * P3.5: `reindex [root]` — принудительный полный ребилд индекса проекта через
 * MCP-сервер project_index (тот же код тулзы и те же allowedRoots-проверки, что в лупе).
 * Без root — ребилд всех корней с существующими файлами индекса (иначе честная ошибка).
 * stdout: одна строка JSON. Сервера project_index нет в конфиге → exit 1.
 */
async function runReindexMode(opts) {
  const { cfg } = loadConfigForSidecar(opts);
  const srvSpec = findMcpServerByScript(cfg, 'project_index.mjs');
  if (!srvSpec) {
    console.error('✗ В конфиге нет MCP-сервера project_index (mcpServers[]) — reindex недоступен');
    process.exit(1);
  }
  let roots = [];
  const argRoot = opts.positional[1];
  if (argRoot) {
    roots = [argRoot];
  } else {
    roots = await existingIndexRoots();
    if (!roots.length) {
      console.error('✗ Нет проиндексированных корней — укажите root явно:');
      console.error('    node src/cli.js --config <cfg> reindex <root>');
      console.error('  (root обязан входить в projectIndex.allowedRoots из tools.config.json)');
      process.exit(1);
    }
  }
  // Ребилд большого проекта может занять минуты — щедрый таймаут вызова (клиентский).
  const filtered = { ...cfg, mcpServers: [{ ...srvSpec, timeoutMs: 300000 }] };
  let res = null;
  try {
    res = await connectMcpServers(filtered, { warn: () => {} });
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: `ошибка MCP-подсистемы: ${(e && e.message) || e}`, results: [] }));
    process.exitCode = 1;
    return;
  }
  const srv = res.servers[0];
  const results = [];
  try {
    if (!srv || srv.status !== 'ready') {
      const err = res.errors[0] || `сервер project_index в статусе: ${srv ? srv.status : 'не запущен'}`;
      console.log(JSON.stringify({ ok: false, error: String(err).slice(0, 300), results: [] }));
      process.exitCode = 1;
      return;
    }
    for (const root of roots) {
      const t0 = Date.now();
      try {
        const text = await srv.callTool('reindex', { root });
        const parsed = JSON.parse(text);
        results.push({
          root,
          ok: !!parsed.ok,
          files: parsed.files_indexed ?? null,
          chunks: parsed.chunks_total ?? null,
          ms: Date.now() - t0,
          metrics: parsed,
        });
      } catch (e) {
        results.push({ root, ok: false, error: String((e && e.message) || e).slice(0, 300), ms: Date.now() - t0 });
      }
    }
  } finally {
    for (const s of res.servers) { try { await s.close(); } catch { /* best-effort */ } }
  }
  const ok = results.length > 0 && results.every((r) => r.ok);
  console.log(JSON.stringify({ ok, results }));
  if (!ok) process.exitCode = 1;
}

/**
 * P3.5: `memory-list [limit]` — список фактов графовой памяти проекта через
 * MCP-сервер project_memory (тулза memory_list). stdout: одна строка JSON.
 * Сервера project_memory нет в конфиге → честная ошибка, exit 1.
 */
async function runMemoryListMode(opts) {
  const { cfg } = loadConfigForSidecar(opts);
  const srvSpec = findMcpServerByScript(cfg, 'project_memory.mjs');
  if (!srvSpec) {
    console.error('✗ В конфиге нет MCP-сервера project_memory (mcpServers[]) — memory-list недоступен');
    process.exit(1);
  }
  const limit = Number(opts.positional[1]);
  const args = { limit: Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.round(limit)) : 50 };
  let res = null;
  try {
    res = await connectMcpServers({ ...cfg, mcpServers: [srvSpec] }, { warn: () => {} });
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: `ошибка MCP-подсистемы: ${(e && e.message) || e}` }));
    process.exitCode = 1;
    return;
  }
  const srv = res.servers[0];
  try {
    if (!srv || srv.status !== 'ready') {
      const err = res.errors[0] || `сервер project_memory в статусе: ${srv ? srv.status : 'не запущен'}`;
      console.log(JSON.stringify({ ok: false, error: String(err).slice(0, 300) }));
      process.exitCode = 1;
      return;
    }
    const text = await srv.callTool('memory_list', args);
    const parsed = JSON.parse(text);
    console.log(JSON.stringify({ ok: true, total: parsed.total, returned: parsed.returned, facts: parsed.facts }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 300) }));
    process.exitCode = 1;
  } finally {
    for (const s of res.servers) { try { await s.close(); } catch { /* best-effort */ } }
  }
}

/**
 * `update [--check]` — самообновление с хаба (updater.js, строго fail-open).
 * --check: только проверить новую версию (force=true — мимо кэша) и напечатать changelog.
 * Иначе: applyUpdate с прогрессом в stdout и честным итогом (ok/sea/error).
 * Ошибки апдейтера дублируются в телеметрию (fire-and-forget, component=updater).
 */
async function runUpdateMode(opts) {
  const { cfg } = loadConfigForSidecar(opts);
  const hubUrl = cfg.hub && cfg.hub.url;
  const token = cfg.hub && cfg.hub.token;
  const auditDir = path.join(HARNESS_ROOT, 'audit');
  const check = process.argv.includes('--check');
  const report = (e) => telemetryReport({
    source: 'cli',
    component: 'updater',
    error_type: (e && e.name) || 'Error',
    message: String((e && e.message) || e).slice(0, 500),
  });
  try {
    if (check) {
      console.log(`Текущая версия: v${PKG.version}`);
      const res = await checkForUpdate({ hubUrl, token, auditDir, currentVersion: PKG.version, force: true });
      if (res.error) {
        report(new Error(res.error));
        console.error(`✗ Проверка обновлений не удалась: ${res.error}`);
        process.exitCode = 1;
        return;
      }
      if (!res.available) {
        console.log('Обновлений нет — установлена актуальная версия.');
        return;
      }
      console.log(`Доступна версия: v${res.version}${res.forceUpdate ? ' (принудительное: текущая < minVersion)' : ''}`);
      const lines = Array.isArray(res.changelog) ? res.changelog
        : (typeof res.changelog === 'string' && res.changelog.trim() ? res.changelog.split('\n') : []);
      if (lines.length) {
        console.log('Изменения:');
        for (const l of lines) console.log(`  - ${String(l).trim()}`);
      }
      return;
    }
    console.log(`Проверяю обновления (текущая версия v${PKG.version})…`);
    const res = await applyUpdate({
      hubUrl,
      token,
      root: HARNESS_ROOT,
      auditDir,
      currentVersion: PKG.version,
      onProgress: (pct) => process.stdout.write(`\r  загрузка: ${pct}%`),
    });
    process.stdout.write('\n');
    if (res.ok) {
      console.log(`✓ Обновление установлено: v${res.version}. Перезапустите rui-harness.`);
      return;
    }
    if (res.sea) {
      console.log(res.message || 'single-exe: скачайте новый бинарник');
      if (res.url) console.log(`  ${res.url}`);
      if (res.instructionFile) console.log(`  Инструкция: ${res.instructionFile}`);
      process.exitCode = 1;
      return;
    }
    report(new Error(res.error || 'неизвестная ошибка'));
    console.error(`✗ Обновление не выполнено: ${res.error || 'неизвестная ошибка'}${res.rolledBack ? ' (выполнен откат из .update-backup)' : ''}`);
    process.exitCode = 1;
  } catch (e) {
    // updater.js сам fail-open, но на всякий случай: честная ошибка + телеметрия.
    report(e);
    console.error(`✗ Ошибка апдейтера: ${(e && e.message) || e}`);
    process.exitCode = 1;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Наш харнес v${PKG.version} — white-room агентный харнесс (Rui ecosystem)

Запуск:
  node harness/src/cli.js                     REPL-чат
  node harness/src/cli.js -m "вопрос"         одноразовый вопрос
  node harness/src/cli.js -s <id>             возобновить сессию
  node harness/src/cli.js -c <путь>           альтернативный конфиг (профиль)
  node harness/src/cli.js --yes               пропустить Reviewing Gate (автоматизация)
  node harness/src/cli.js --no-stream         без стрима
  node harness/src/cli.js -q                  тихий режим

Команды sidecar'а (панель «Руки» Rui-Desktop; JSON в stdout, без TTY):
  node harness/src/cli.js status              диагностика: MCP-серверы, индекс, память, леджер, safety-gate
  node harness/src/cli.js reindex [root]      принудительный полный ребилд индекса проекта
  node harness/src/cli.js memory-list [limit] список фактов графовой памяти проекта
  node harness/src/cli.js update [--check]     самообновление с хаба (--check — только проверка)

Команды REPL: /new /sessions /resume <id> /stats /help /exit`);
    return;
  }

  // P3.5: подкоманды sidecar'а — one-shot, JSON в stdout, без REPL/сессий/хаба/LLM.
  // Неизвестная позиционная команда → честная ошибка (раньше молча запускался REPL
  // и висел на stdin — для sidecar'а это сценарий зависания, теперь не так).
  const sub = String(opts.positional[0] || '').toLowerCase();
  if (sub === 'status') return runStatusMode(opts);
  if (sub === 'reindex') return runReindexMode(opts);
  if (sub === 'memory-list') return runMemoryListMode(opts);
  if (sub === 'update') return runUpdateMode(opts);
  if (opts.positional.length) {
    console.error(`✗ Неизвестная команда: ${opts.positional[0]}. Доступно: status, reindex, memory-list, update (см. --help).`);
    process.exit(1);
  }

  let cfg;
  try {
    cfg = loadConfig(opts.config);
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }
  const cfgErrors = validateConfig(cfg);
  if (cfgErrors.length) {
    console.error('✗ Конфиг не прошёл валидацию:');
    for (const err of cfgErrors) console.error(`  - ${err}`);
    console.error('  Подсказка: скопируй config.template.json в config.json и заполни поля.');
    process.exit(1);
  }
  // H1: если hub.url смотрит в localhost — поднимаем SSH-туннель до сервера сами (fail-open).
  await ensureHubTunnel(cfg, { warn: (s) => console.error(s) });
  // P1 A3v1: хаб = пульт харнесса — при старте тянем конфиг с хаба (fail-open:
  // ошибка сети/401/таймаут → работаем с локальным config.json; файл на диске не пишем).
  const hubResult = await hubStartup(cfg);
  cfg = hubResult.cfg;
  if (hubResult.pulled && !opts.quiet) {
    console.log(`[hub] конфиг с ${cfg.hub.url} подтянут: секции ${hubResult.sections.join(', ') || '(пусто)'} смержены поверх локальных`);
  }
  // Этап 1: авто-сбор ошибок (рубильник cfg.telemetry.enabled, по умолчанию true).
  // Досылаем офлайн-очередь прошлого запуска, ставим глобальные перехватчики,
  // отмечаем старт в breadcrumbs. Всё fail-open: телеметрия не роняет харнесс.
  const tel = initTelemetry(cfg, { version: PKG.version, auditDir: path.join(HARNESS_ROOT, 'audit') });
  installGlobalHandlers(tel);
  tel.breadcrumb('cli:start');
  tel.flushPending().catch(() => {});
  // Автообновление: тихая неблокирующая проверка (fail-open — старт не задерживает и не роняет).
  // Промис сохраняем в переменную; строку о новой версии печатаем асинхронно сразу после
  // получения результата (внутри checkForUpdate таймаут 3 с), до/после баннера — не задерживая старт.
  const updateCheckPromise = checkForUpdate({
    hubUrl: cfg.hub && cfg.hub.url,
    token: cfg.hub && cfg.hub.token,
    auditDir: path.join(HARNESS_ROOT, 'audit'),
    currentVersion: PKG.version,
  }).catch(() => null);
  updateCheckPromise.then((res) => {
    if (res && res.available && res.version && res.version !== PKG.version) {
      console.log(`[update] Доступна v${res.version} — выполните: rui-harness update`);
    }
  }).catch(() => { /* апдейтер fail-open: молча */ });
  // P1 A3(b): потребление конфига хаба в LLM-вызовах. provider.baseUrl/model — оверрайд активного
  // провайдера (рантайм, config.json на диске не пишется); sampling.temperature/top_p/max_tokens —
  // в аргументы каждого вызова модели. Fail-soft: нет секций — локальный конфиг без изменений;
  // битое поле — warn + дефолт движка (ENGINE_DEFAULTS), ран никогда не падает из-за хаба.
  const llm = resolveLlmSettings(cfg, { warn: (s) => console.error(s) });
  const effProviderCfg = applyProviderOverrides(cfg, llm);
  tel.breadcrumb('provider:' + (cfg.activeProvider || '?'));
  const hasSampling = Object.keys(llm.sampling).length > 0;
  if (!opts.quiet && (hubResult.pulled || llm.provider.baseUrl || llm.provider.model || hasSampling)) {
    const parts = [`baseUrl=${effProviderCfg ? effProviderCfg.baseURL : '?'}`, `model=${effProviderCfg ? effProviderCfg.model : '?'}`];
    if (hasSampling) parts.push(`temperature=${llm.sampling.temperature}`, `top_p=${llm.sampling.top_p}`, `max_tokens=${llm.sampling.maxTokens}`);
    console.log(`[hub] LLM-настройки: ${parts.join(', ')}${hubResult.pulled ? ' (источник: хаб)' : ''}`);
  }
  opts.sampling = hasSampling ? llm.sampling : null;
  opts.suppressDeltas = !!opts.message;
  const app = new HarnessApp(cfg, opts);
  // P3.1: MCP-серверы подключаем ДО первой сессии — их тулзы должны быть в схемах модели.
  await app.connectMcp();

  // Reviewing Gate wiring: confirmFn ОБЯЗАН быть поставлен ДО openSession — луп захватывает
  // наличие колбэка при создании сессии (регрессия R2-INT-01 раунда 2: первая REPL-сессия
  // не спрашивала подтверждение). В one-shot confirmFn остаётся null → честный
  // no(no-confirm-callback). confirmFn не зависит от rl — работает и в пайп-REPL.
  let confirmPending = null; // resolver Reviewing Gate
  let autoDecline = false;   // EOF/слив очереди: гейт отказывает автоматически (отвечать некому) — R2-INT-02
  if (!opts.message) {
    app.confirmFn = (name, brief) => {
      if (autoDecline) return Promise.resolve(false);
      return new Promise((resolve) => {
        confirmPending = resolve;
        // P3.4: MCP-тулзы — подпись safety-gate; встроенные — Reviewing Gate. Полное
        // описание вызова: имя тулза + аргументы с маскировкой секретов (brief из лупа).
        const label = String(name).startsWith('mcp__') ? 'safety-gate MCP' : 'Reviewing Gate';
        process.stdout.write(`\n  [${label}] ${name} ${brief}\n  Выполняем? [y/N] `);
      });
    };
  }
  const loop = app.openSession(opts.newSession ? null : opts.session);

  const askOnce = async (text) => {
    app.lastTurnSawDelta = false;
    let res;
    try {
      res = await loop.run(text);
    } catch (e) {
      // Ошибка хода тоже в аудит и turn_end с явным stopReason=error (enterprise-аудит:
      // без этого сессия обрывалась на session_start→budget→session_end без turn_end).
      app.audit.write({ type: 'turn_end', stopReason: 'error', error: String((e && e.message) || e).slice(0, 300), stats: loop.ledger.report() });
      throw e;
    }
    // Финальный текст печатаем, если стрима не было (one-shot или --no-stream):
    // в -q скрипты получают ответ в stdout, служебные строки — в stderr.
    if (!app.lastTurnSawDelta && res.text) process.stdout.write(res.text + '\n');
    const svc = opts.quiet ? (s) => process.stderr.write(s) : (s) => process.stdout.write(s);
    if (res.stopReason !== 'done') svc(`\n[стоп: ${res.stopReason}]\n`);
    svc(`  📊 ${res.stats}\n`);
    app.audit.write({ type: 'turn_end', stopReason: res.stopReason, stats: res.stats, textChars: (res.text || '').length });
    return res;
  };

  if (opts.message) {
    try {
      await askOnce(opts.message);
    } catch (e) {
      console.error(`\n✗ Ошибка: ${e.message}`);
      process.exitCode = 1;
    }
    app.audit.write({ type: 'session_end', turns: loop.ledger.calls });
    // P1 A3v1: журнал сессии в хаб (best-effort: таймаут 5с, ошибка — тихий warn в stderr).
    await pushSessionEnd(app.cfg, {
      session_id: app.sessionId,
      kind: 'session_end',
      summary: `one-shot: ${loop.ledger.report()}`.slice(0, 500),
      metrics: sessionEndMetrics(loop.ledger),
    });
    await app.closeMcp(); // P3.1: не оставляем дочерние процессы MCP-серверов
    return;
  }

  // REPL
  const rl = readline.createInterface({ input: process.stdin, terminal: true });
  console.log(`\nНаш харнес v${PKG.version} | провайдер: ${app.providerCfg.displayName || app.providerCfg.model} | сессия: ${app.sessionId}`);
  console.log('Вводи текст; /new — новая сессия; /sessions — список; /exit — выход.\n');

  const prompt = () => rl.setPrompt(`ты [${app.sessionId}]> `);
  prompt();
  rl.prompt();

  let active = null;          // живой запрос: /exit и EOF не режут его на полуслове
  const queued = [];          // текст, введённый во время хода
  // P3.4: состояние для мгновенных команд без LLM.
  let lastUserText = null;    // последнее пользовательское сообщение, отправленное модели
  let lastLocalStep = null;   // последний локальный шаг (мгновенная команда) — повторяем без модели
  // confirmFn и confirmPending провязаны ДО openSession (см. начало main()) — R2-INT-01.

  const handleLine = (line) => {
    const text = line.trim();
    // Ответ на гейт — первым делом (включая пустую строку = отказ).
    if (confirmPending) {
      const resolveFn = confirmPending;
      confirmPending = null;
      resolveFn(/^(y|д|yes|да)$/i.test(text));
      if (!rl.closed) { prompt(); rl.prompt(); }
      return;
    }
    if (!text) { prompt(); rl.prompt(); return; }
    // P3.4: мгновенные команды без LLM (~0 мс, обрабатываются ДО отправки в модель).
    // В one-shot (-m) не применяются — там нет REPL-цикла (честно: см. отчёт P3.4).
    const lower = text.toLowerCase();
    if (lower === 'стоп' || lower === 'stop') {
      const wasActive = loop.requestStop();
      lastLocalStep = 'стоп';
      console.log(wasActive
        ? '  [стоп] останавливаю ход: отмена на границе шагов / прерывание запроса к модели.'
        : '  [стоп] останавливать нечего: активного хода нет.');
      prompt(); rl.prompt(); return;
    }
    if (lower === 'отмени' || lower === 'undo-cancel' || lower === 'undo_cancel') {
      const wasActive = loop.requestStop();
      queued.length = 0; // отмена текущих шагов + очистка очереди ожидания
      lastLocalStep = 'отмени';
      console.log(wasActive
        ? '  [отменено] текущий шаг/ход отменён, очередь ожидания очищена.'
        : '  [отменено] активного шага нет; очередь очищена.');
      prompt(); rl.prompt(); return;
    }
    if (lower === 'повтори' || lower === 'retry') {
      // Повтор последнего шага БЕЗ нового вызова модели (если возможно), иначе честный ответ.
      if (lastLocalStep) {
        console.log(`  [повтори] последний шаг — локальная команда «${lastLocalStep}». Повторяю без модели:`);
        if (lastLocalStep === 'стоп') {
          const wasActive = loop.requestStop();
          console.log(wasActive ? '  [стоп] останавливаю ход.' : '  [стоп] останавливать нечего.');
        } else {
          loop.requestStop();
          queued.length = 0;
          console.log('  [отменено] шаг отменён, очередь очищена.');
        }
      } else if (lastUserText) {
        console.log('  [повтори] последний шаг — ход модели. Повтор требует нового вызова модели,');
        console.log('         а мгновенные команды его не делают. Отправь запрос заново (или /stats).');
      } else {
        console.log('  [повтори] нечего повторять: ещё не было ни одного шага.');
      }
      prompt(); rl.prompt(); return;
    }
    if (text === '/exit' || text === '/quit') { rl.close(); return; }
    if (text === '/help') {
      console.log('/new — новая сессия | /sessions — список | /resume <id> — возобновить | /stats — токены и бюджет | /exit — выход');
      prompt(); rl.prompt(); return;
    }
    if (text === '/sessions') {
      for (const s of app.store.list().slice(0, 10)) {
        console.log(`  ${s.id}  ${new Date(s.modified).toISOString().slice(0, 16).replace('T', ' ')}  ${s.userMsgs} msg  ${Math.round(s.bytes / 1024)}KB`);
      }
      prompt(); rl.prompt(); return;
    }
    if (text === '/stats') {
      if (active) console.log('  [предупреждение: ход активен — статистика может отставать от реального положения]');
      console.log(`  ${loop.ledger.report()}`);
      console.log(`  бюджет: cw=${loop.budget.contextWindow}, mt=${loop.budget.maxTokens}, порог компакции=${loop.budget.compactThreshold}, hardLimit=${loop.budget.hardLimit}`);
      prompt(); rl.prompt(); return;
    }
    if (text === '/new') {
      if (active) { console.log('  [/new — дождись завершения текущего хода]'); prompt(); rl.prompt(); return; }
      const newLoop = app.openSession(null);
      Object.assign(loop, newLoop);
      console.log(`  новая сессия: ${app.sessionId}`);
      prompt(); rl.prompt(); return;
    }
    if (text.startsWith('/resume ')) {
      if (active) { console.log('  [/resume — дождись завершения текущего хода]'); prompt(); rl.prompt(); return; }
      const id = text.slice(8).trim();
      const newLoop = app.openSession(id);
      Object.assign(loop, newLoop);
      prompt(); rl.prompt(); return;
    }
    // Ввод во время живого хода: гейт-ответы выше, остальное — в очередь.
    if (active) {
      queued.push(text);
      process.stdout.write('\n  [в очереди — выполню после текущего хода]\n');
      return;
    }
    // P3.4: фиксируем последний шаг для «повтори» (ход модели — не локальный повтор).
    lastUserText = text;
    lastLocalStep = null;
    active = askOnce(text)
      .catch(e => { console.error(`\n✗ Ошибка: ${e.message}`); })
      .finally(() => {
        active = null;
        process.stdout.write('\n');
        if (!rl.closed) { prompt(); rl.prompt(); }
        // Очередь сливает .finally только пока readline жив. При закрытом rl (EOF//exit)
        // элемент НЕ достаем: иначе гонка finally-vs-finish теряла бы его молча
        // (живой прогон 25.12: Q2 из пайпа пропал). Слив при close — забота finish().
        if (!rl.closed) {
          const next = queued.shift();
          if (next) handleLine(next);
        }
      });
  };

  rl.on('line', handleLine);

  const finish = async () => {
    // Висящее подтверждение гейта — закрываем отказом, чтобы ход не висел вечно.
    if (confirmPending) { const resolveFn = confirmPending; confirmPending = null; resolveFn(false); }
    autoDecline = true; // все последующие гейт-вопросы (слив очереди) — автоотказ: R2-INT-02
    if (active) {
      // EOF (пайп) при живом запросе — доживаем его, чтобы не потерять ответ и сессию.
      try { await active; } catch { /* ошибки уже показаны */ }
    }
    // Слив очереди: ввод, пришедший во время живого хода, не теряется даже при
    // close/EOF/Ctrl+C (enterprise-аудит 25.12: очередь молча выбрасывалась).
    while (queued.length) {
      const next = queued.shift();
      try { await askOnce(next); } catch { /* ошибки уже показаны */ }
    }
    app.audit.write({ type: 'session_end', turns: loop.ledger.calls });
    // P1 A3v1: журнал сессии в хаб (best-effort; finish() доживает перед process.exit).
    await pushSessionEnd(app.cfg, {
      session_id: app.sessionId,
      kind: 'session_end',
      summary: `REPL: ${loop.ledger.report()}`.slice(0, 500),
      metrics: sessionEndMetrics(loop.ledger),
    });
    await app.closeMcp(); // P3.1: не оставляем дочерние процессы MCP-серверов
    console.log(`\nСессия ${app.sessionId} сохранена в ${path.relative(process.cwd(), app.store.filePath(app.sessionId))}`);
  };

  rl.on('close', async () => { await finish(); process.exit(0); });
  process.on('SIGINT', async () => {
    process.removeAllListeners('SIGINT'); // повторный Ctrl+C во время finish — не рекурсия
    await finish();
    process.exit(0);
  });
}

main().catch(e => {
  console.error(`✗ Фатальная ошибка: ${(e && e.message) || e}`);
  if (process.env.HARNESS_DEBUG) console.error(e);
  process.exit(1);
});
