// mcp.js — MCP stdio-клиент (P3.1, «хребет рук» харнесса).
//
// Подключает внешние MCP-серверы инструментов (agent-browser, project-memory,
// fetch/markitdown и т.п.) к агентному лупу rui-harness. Транспорт — stdio:
// сервер спавнится как дочерний процесс (command+args+env из config.json),
// обмен — JSON-RPC 2.0 поверх stdin/stdout: по одному JSON-сообщению на строку
// (newline-delimited JSON; внутри сообщений переводов строк быть не должно).
//
// ПИННИНГ ВЕРСИИ ПРОТОКОЛА: MCP_PROTOCOL_VERSION = '2025-06-18' зафиксирована
// в коде (константа ниже). Харнесс объявляет её в initialize. Если сервер
// отвечает известной, но другой версией (2024-11-05 / 2025-03-26) — работаем
// с предупреждением; неизвестную версию — тоже предупреждаем, ран не роняем
// (fail-soft). Смена пина — осознанное решение с тестами, не «между делом».
//
// Ошибки нормализуются в McpError с кодами: spawn_failed / handshake_failed /
// timeout / server_exit / protocol / tool_error / unavailable. Луп НЕ падает:
// ошибка сервера превращается в честный текст, который видит модель
// (loop.js executeTool уже ловит исключения тулзов).
//
// Безопасность:
//  - env серверов (секреты) не логируется и не печатается нигде;
//  - аргументы тулзов в журнал — с маскировкой полей password/token/key/secret
//    (maskMcpArgs) и общим maskSecrets по значениям;
//  - журнал: локальный audit (type=mcp_call) + best-effort push в harness_journal
//    хаба (kind=mcp_call); хаб недоступен — тихий пропуск, локальный аудит —
//    источник истины;
//  - TODO(allowlist): доменный/path-allowlist — ответственность тулз-серверов,
//    клиент его НЕ применяет. Задел под конфиг: если серверу нужен фрагмент
//    конфига (например, allowedDomains), конкретный тулз может принимать его в своих
//    arguments; общий автоматический проброс mcpServers[].env/allowlist в
//    tools/call — сознательно НЕ делаем (решение P3.1, см. отчёт).
//
// Windows: spawn без shell — command должен быть исполняемым файлом или
// абсолютным путём (node.exe, python.exe). .cmd/.bat-обёртки и пути с пробелами
// требуют shell-режима — осознанно не включаем (вектор инъекции); см. риски
// в отчёте P3.1.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskSecrets } from './safety.js';
import { pushJournal, hubEnabled } from './hub.js';
// P3.4: fail-closed проверка доменов переиспользуется из read_page-модуля (не дублируем
// логику allowlist/приватных IP). Импорт безопасен: serve() в read_page.mjs защищён
// проверкой «запущен ли напрямую», createMcpServer инертен, loadConfig читает конфиг
// и при его отсутствии возвращает {} — побочек для процесса харнесса нет.
import { validatePageUrl } from '../scripts/tools/read_page.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Зафиксированная версия протокола MCP (пиннинг; см. докстринг выше). */
export const MCP_PROTOCOL_VERSION = '2025-06-18';
/** Версии протокола, с которыми продолжаем работу после предупреждения. */
export const KNOWN_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];
/** Дефолтный таймаут одного запроса к серверу, мс (config: mcpServers[].timeoutMs). */
export const DEFAULT_MCP_TIMEOUT_MS = 30000;
/** Дефолтный лимит одновременных MCP-серверов (config: mcp.maxConcurrentServers). */
export const DEFAULT_MAX_CONCURRENT_SERVERS = 4;

function pkgVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Ошибка MCP-клиента с машиночитаемым кодом (см. коды в докстринге). */
// Этап 1: авто-сбор ошибок (fail-open; no-op до initTelemetry).
import { telemetryReport, telemetryBreadcrumb } from './telemetry.js';

export class McpError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'McpError';
    this.code = code;
  }
}

// Ключи аргументов, значения которых маскируются в журнале (секреты).
const SECRET_KEY_RE = /(pass(word|wd)?|token|secret|api[_-]?key|apikey|credential|auth(orization)?|private[_-]?key|cookie|session[_-]?id)/i;

/**
 * Глубокая маскировка аргументов тулза для журнала: поля с именами-секретами
 * заменяются на '***' ЦЕЛИКОМ (значение не попадает в журнал ни при каких
 * условиях), строковые значения прогоняются через maskSecrets. Глубина рекурсии
 * ограничена 6 (защита от циклических/глубоких структур).
 */
export function maskMcpArgs(args, depth = 0) {
  if (depth > 6) return '…';
  if (args === null || args === undefined) return args;
  if (Array.isArray(args)) return args.map((a) => maskMcpArgs(a, depth + 1));
  if (typeof args === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(args)) {
      out[k] = SECRET_KEY_RE.test(k) ? '***' : maskMcpArgs(v, depth + 1);
    }
    return out;
  }
  if (typeof args === 'string') return maskSecrets(args);
  return args;
}

/** Короткая срезка аргументов для журнала (маскировка + обрезка, как AuditLog.argsBrief). */
export function argsBriefMasked(args) {
  try {
    const s = JSON.stringify(maskMcpArgs(args ?? {}));
    return maskSecrets(s.length > 200 ? s.slice(0, 200) + '…' : s);
  } catch {
    return '(нестрингофицируемо)';
  }
}

// ---------- P3.4: fail-closed доменный allowlist (браузерный контур) ----------
//
// Перед tools/call у сервера с настроенным allowedDomains проверяем URL/домены в
// аргументах (паттерн Cage: не прошли проверку — прямой выход запрещён). Логика
// allowlist/приватных IP переиспользуется из read_page.mjs (validatePageUrl).
// Это клиентский уровень (P3.1): работает для ЛЮБОГО MCP-сервера (включая мок-тулзы
// в тестах) и служит safety-net даже если нативная containment сервера не настроена.

/** Ключи аргументов, значения которых трактуются как URL/домен. */
const URL_ARG_KEYS = /^(url|href|uri|link|target|domain|host|site|webpage|page|address|origin)$/i;

/** «Голый» домен без схемы: example.com / sub.example.co.uk (без пробелов и схемы). */
const BARE_DOMAIN_RE = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/**
 * Собрать хостнеймы из аргументов тулза (глубокий обход, глубина ≤6).
 * Полные URL (http/https) и «голые» домены под URL-ключами. Прочие строки игнорируем
 * (чтобы не валидировать произвольный текст/селекторы как домен).
 * @returns {Map<string, {raw: string, fullUrl: boolean}>} hostname -> источник
 */
export function collectUrlDomains(args, out = new Map(), depth = 0) {
  if (depth > 6) return out;
  if (typeof args === 'string') {
    if (/^https?:\/\//i.test(args)) {
      try { out.set(new URL(args).hostname, { raw: args, fullUrl: true }); } catch { /* битый URL — пропуск */ }
    }
    return out;
  }
  if (Array.isArray(args)) {
    for (const a of args) collectUrlDomains(a, out, depth + 1);
    return out;
  }
  if (args && typeof args === 'object') {
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === 'string' && URL_ARG_KEYS.test(k)) {
        if (/^https?:\/\//i.test(v)) {
          try { out.set(new URL(v).hostname, { raw: v, fullUrl: true }); } catch { /* битый URL */ }
        } else if (BARE_DOMAIN_RE.test(v.trim())) {
          out.set(v.trim().toLowerCase(), { raw: v.trim(), fullUrl: false });
        }
      } else {
        collectUrlDomains(v, out, depth + 1);
      }
    }
  }
  return out;
}

/** Допустим ли хост по allowlist (точный или поддомен; зеркалирует validatePageUrl). */
export function domainAllowed(hostname, allow) {
  const h = String(hostname).toLowerCase();
  return (allow || []).some((d) => {
    const dd = String(d).toLowerCase().replace(/^\./, '');
    return h === dd || h.endsWith('.' + dd);
  });
}

/**
 * Валидация секции mcpServers/mcp конфига. Битый конфиг — список честных ошибок
 * (CLI печатает и выходит с кодом 1, не крашится). Невалидные записи в servers
 * не попадают.
 * @returns {{errors: string[], servers: Array<{name,command,args,env,timeoutMs,enabled}>, limit: number}}
 */
export function validateMcpConfig(cfg) {
  const errors = [];
  const servers = [];
  let limit = DEFAULT_MAX_CONCURRENT_SERVERS;

  const mcpSec = cfg && cfg.mcp;
  if (mcpSec !== undefined) {
    if (!mcpSec || typeof mcpSec !== 'object' || Array.isArray(mcpSec)) {
      errors.push('секция mcp должна быть объектом');
    } else if (mcpSec.maxConcurrentServers !== undefined) {
      const v = mcpSec.maxConcurrentServers;
      if (!Number.isInteger(v) || v <= 0) {
        errors.push(`mcp.maxConcurrentServers должен быть положительным целым (получено ${JSON.stringify(v)})`);
      } else {
        limit = v;
      }
    }
  }

  const list = cfg && cfg.mcpServers;
  if (list === undefined) return { errors, servers, limit };
  if (!Array.isArray(list)) {
    errors.push('mcpServers должен быть массивом');
    return { errors, servers, limit };
  }

  // Дубликаты имён инвалидируют ВСЕ записи с этим именем (и первую, и повтор):
  // имя — ключ тулзов mcp__<name>__<tool>, неоднозначность недопустима.
  const nameCount = new Map();
  for (const s of list) {
    if (s && typeof s === 'object' && !Array.isArray(s) && typeof s.name === 'string') {
      nameCount.set(s.name, (nameCount.get(s.name) || 0) + 1);
    }
  }
  list.forEach((s, i) => {
    const where = `mcpServers[${i}]`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      errors.push(`${where} — не объект`);
      return;
    }
    let ok = true;
    if (typeof s.name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s.name)) {
      errors.push(`${where}.name — непустая строка из [A-Za-z0-9_-]+ (получено ${JSON.stringify(s.name)})`);
      ok = false;
    } else if (nameCount.get(s.name) > 1) {
      errors.push(`${where}.name — дубликат имени «${s.name}» (неоднозначные имена недопустимы)`);
      ok = false;
    }
    if (typeof s.command !== 'string' || !s.command.trim()) {
      errors.push(`${where}.command — непустая строка`);
      ok = false;
    }
    if (s.args !== undefined && (!Array.isArray(s.args) || s.args.some((a) => typeof a !== 'string'))) {
      errors.push(`${where}.args — массив строк`);
      ok = false;
    }
    if (s.env !== undefined && (!s.env || typeof s.env !== 'object' || Array.isArray(s.env) || Object.values(s.env).some((v) => typeof v !== 'string'))) {
      errors.push(`${where}.env — объект «строка: строка»`);
      ok = false;
    }
    if (s.timeoutMs !== undefined && (!Number.isFinite(s.timeoutMs) || s.timeoutMs <= 0)) {
      errors.push(`${where}.timeoutMs — положительное число (получено ${JSON.stringify(s.timeoutMs)})`);
      ok = false;
    }
    if (s.enabled !== undefined && typeof s.enabled !== 'boolean') {
      errors.push(`${where}.enabled — булево значение`);
      ok = false;
    }
    // P3.4: явный список мутаций сервера (safety-gate Freefall) + allowlist доменов
    // (fail-closed браузер). Оба — массивы строк; битый тип инвалидирует запись.
    if (s.mutatingTools !== undefined && (!Array.isArray(s.mutatingTools) || s.mutatingTools.some((t) => typeof t !== 'string'))) {
      errors.push(`${where}.mutatingTools — массив строк (имена тулзов сервера)`);
      ok = false;
    }
    if (s.allowedDomains !== undefined && (!Array.isArray(s.allowedDomains) || s.allowedDomains.some((d) => typeof d !== 'string'))) {
      errors.push(`${where}.allowedDomains — массив строк (домены allowlist)`);
      ok = false;
    }
    if (ok) {
      servers.push({
        name: s.name,
        command: s.command,
        args: Array.isArray(s.args) ? s.args : [],
        env: s.env && typeof s.env === 'object' ? s.env : {},
        timeoutMs: Number.isFinite(s.timeoutMs) && s.timeoutMs > 0 ? s.timeoutMs : DEFAULT_MCP_TIMEOUT_MS,
        enabled: s.enabled !== false,
        mutatingTools: Array.isArray(s.mutatingTools) ? s.mutatingTools : null,
        allowedDomains: Array.isArray(s.allowedDomains) ? s.allowedDomains : null,
      });
    }
  });

  return { errors, servers, limit };
}

/** Извлечь текст из результата tools/call (content-массив или строка). */
function extractCallText(result) {
  if (result === null || result === undefined) return '(пустой ответ сервера)';
  if (typeof result === 'string') return result;
  const content = result.content;
  if (typeof content === 'string') return content || '(пустой ответ сервера)';
  if (Array.isArray(content)) {
    const parts = content.map((c) => {
      if (!c || typeof c !== 'object') return String(c);
      if (c.type === 'text') return c.text ?? '';
      if (c.type === 'image') return '[изображение от сервера]';
      if (c.type === 'resource') return c.resource?.text ?? `[resource ${c.resource?.uri || ''}]`;
      return `[${c.type || 'unknown'}]`;
    });
    const joined = parts.filter(Boolean).join('\n');
    return joined || '(пустой ответ сервера)';
  }
  return JSON.stringify(result).slice(0, 500);
}

/**
 * Один MCP-сервер: spawn + initialize handshake + tools/list + tools/call.
 * Статусы: disabled (enabled=false) / connecting / ready / dead / error / closed / skipped (лимит).
 */
export class McpServer {
  /**
   * @param {object} spec — нормализованная запись {name, command, args, env, timeoutMs, enabled}
   * @param {object} deps — {audit, hubCfg, warn}
   */
  constructor(spec, { audit = null, hubCfg = null, warn = () => {} } = {}) {
    this.name = spec.name;
    this.command = spec.command;
    this.args = spec.args || [];
    this.env = spec.env || {};
    this.timeoutMs = spec.timeoutMs || DEFAULT_MCP_TIMEOUT_MS;
    this.enabled = spec.enabled !== false;
    // P3.4: доменный allowlist сервера (fail-closed браузер). null = не задан.
    this.allowedDomains = Array.isArray(spec.allowedDomains) ? spec.allowedDomains : null;
    this.audit = audit;
    this.hubCfg = hubCfg;
    this.warn = warn;
    this.status = this.enabled ? 'idle' : 'disabled';
    this.tools = [];
    this.child = null;
    this.serverInfo = null;
    this.protocolVersion = null;
    this._pending = new Map(); // id -> {resolve, reject, timer, method}
    this._lastId = 0;
    this._buf = '';
    this._exitDetail = null;
  }

  get isDead() {
    return this.status === 'dead' || this.status === 'error' || this.status === 'closed';
  }

  /** Spawn + initialize + tools/list. Бросает McpError при неудаче (сервер остаётся мёртвым). */
  async connect() {
    if (this.status === 'ready') return this;
    if (!this.enabled) throw new McpError('unavailable', `сервер «${this.name}» отключён (enabled=false)`);
    this.status = 'connecting';
    try {
      await this._spawn();
      const init = await this._request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'rui-harness', version: pkgVersion() },
      });
      const pv = init && init.protocolVersion;
      this.protocolVersion = pv || null;
      this.serverInfo = (init && init.serverInfo) || null;
      if (!pv) {
        this.warn(`[mcp] сервер «${this.name}» не вернул protocolVersion в initialize — продолжаем\n`);
      } else if (!KNOWN_PROTOCOL_VERSIONS.includes(pv)) {
        this.warn(`[mcp] сервер «${this.name}» ответил версией протокола «${pv}» (харнесс пинит «${MCP_PROTOCOL_VERSION}») — продолжаем, совместимость не гарантирована\n`);
      }
      this._notify('notifications/initialized', {});
      const list = await this._request('tools/list', {});
      this.tools = Array.isArray(list && list.tools) ? list.tools : [];
      this.status = 'ready';
      return this;
    } catch (e) {
      this.status = this.status === 'connecting' ? 'error' : this.status;
      await this._kill();
      const me = e instanceof McpError ? e : new McpError('handshake_failed', `сервер «${this.name}»: ${(e && e.message) || e}`);
      telemetryReport({ source: 'cli', component: 'mcp', error_type: me.code || 'handshake_failed', message: me.message });
      throw me;
    }
  }

  /**
   * Вызов тулза сервера. Возвращает текст результата; бросает McpErro
   * (tool_error/timeout/server_exit/unavailable/protocol). Каждый вызов —
   * в локальный аудит и best-effort в хаб-журнал.
   */
  async callTool(toolName, args) {
    telemetryBreadcrumb('mcp:call:' + toolName);
    const t0 = Date.now();
    let status = 'ok';
    let errMsg = null;
    try {
      // P3.4: fail-closed доменный allowlist — проверяем URL/домены в аргументах ДО
      // вызова сервера (паттерн Cage). Отказ = честная ошибка модели (McpError →
      // loop.executeTool превратит в текст тулза), луп не падает.
      if (this.allowedDomains && this.allowedDomains.length) {
        const domains = collectUrlDomains(args || {});
        for (const [hostname, info] of domains) {
          const v = info.fullUrl
            ? validatePageUrl(info.raw, { allowedDomains: this.allowedDomains })
            : (domainAllowed(hostname, this.allowedDomains)
              ? { ok: true }
              : { ok: false, error: `домен «${hostname}» не в allowlist (${this.allowedDomains.join(', ')})` });
          if (!v.ok) {
            const msg = `allowlist (fail-closed): ${v.error}. Разрешённые домены: ${this.allowedDomains.join(', ')}`;
            status = 'url_denied';
            errMsg = msg;
            throw new McpError('url_denied', msg);
          }
        }
      }
      const result = await this._request('tools/call', { name: toolName, arguments: args || {} });
      const text = extractCallText(result);
      if (result && typeof result === 'object' && result.isError) {
        status = 'tool_error';
        errMsg = text;
        throw new McpError('tool_error', `сервер «${this.name}», тулз «${toolName}» вернул ошибку: ${text}`);
      }
      return text;
    } catch (e) {
      if (!(e instanceof McpError)) {
        status = 'error';
        errMsg = String((e && e.message) || e);
        throw new McpError('error', errMsg);
      }
      status = e.code === 'tool_error' ? 'tool_error' : (e.code === 'url_denied' ? 'url_denied' : 'error');
      errMsg = e.message;
      throw e;
    } finally {
      this._journal({ tool: toolName, args, status, ms: Date.now() - t0, error: errMsg });
    }
  }

  /** Закрыть сервер: отклонить хвосты запросов, убить процесс. Идемпотентно. */
  async close() {
    if (!this.child || this.status === 'closed') return;
    this.status = 'closed';
    this._rejectAllPending(new McpError('unavailable', `сервер «${this.name}» закрыт харнессом`));
    await this._kill();
  }

  // ---------- внутреннее ----------

  /**
   * env для дочернего процесса сервера. P3.4: для agent-browser с настроенным
   * allowedDomains пробрасываем нативную containment AGENT_BROWSER_ALLOWED_DOMAINS
   * (comma-separated доменные паттерны — формат из справки agent-browser), если
   * пользователь явно не задал эту переменную в mcpServers[].env. Явный env
   * приоритетнее авто-проброса. Нативная containment требует свежего browser-контекста
   * (без profile/session/restore) — при конфликте сервер честно упадёт при спавне,
   * харнесс отработает fail-soft (warn + работа без тулз этого сервера).
   */
  _spawnEnv() {
    const env = { ...process.env, ...this.env };
    if (
      this.name === 'agent-browser' &&
      this.allowedDomains && this.allowedDomains.length &&
      !('AGENT_BROWSER_ALLOWED_DOMAINS' in this.env)
    ) {
      env.AGENT_BROWSER_ALLOWED_DOMAINS = this.allowedDomains.join(',');
    }
    return env;
  }

  _spawn() {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(this.command, this.args, {
          // env сервера — секретный: наружу (логи/ошибки) не отдаётся нигде.
          env: this._spawnEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (e) {
        this.status = 'error';
        const me = new McpError('spawn_failed', `не удалось запустить сервер «${this.name}» (${this.command}): ${e.message}`);
        telemetryReport({ source: 'cli', component: 'mcp', error_type: 'spawn_failed', message: me.message });
        reject(me);
        return;
      }
      this.child = child;
      let settled = false;
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      child.on('error', (e) => {
        this._exitDetail = e.message;
        if (!settled) {
          settled = true;
          this.status = 'error';
          const me = new McpError('spawn_failed', `сервер «${this.name}» не запускается (${this.command}): ${e.message}`);
          telemetryReport({ source: 'cli', component: 'mcp', error_type: 'spawn_failed', message: me.message });
          reject(me);
        }
        const se = new McpError('server_exit', `сервер «${this.name}» завершился с ошибкой: ${e.message}`);
        telemetryReport({ source: 'cli', component: 'mcp', error_type: 'server_exit', message: se.message });
        this._rejectAllPending(se);
      });
      child.on('exit', (code, signal) => {
        this._exitDetail = `код ${code}${signal ? `, сигнал ${signal}` : ''}`;
        if (this.status !== 'closed') {
          this.status = 'dead';
          const se = new McpError('server_exit', `сервер «${this.name}» завершился (${this._exitDetail})`);
          telemetryReport({ source: 'cli', component: 'mcp', error_type: 'server_exit', message: se.message });
          this._rejectAllPending(se);
        }
      });
      child.stdout.on('data', (c) => this._onStdout(c));
      child.stderr.on('data', (c) => {
        const s = c.toString('utf8').trim();
        if (s) this.warn(`[mcp:${this.name}] stderr: ${maskSecrets(s.slice(0, 300))}\n`);
      });
      child.stdin.on('error', () => { /* сервер умер — exit-хендлер разберётся */ });
    });
  }

  _onStdout(chunk) {
    this._buf += chunk.toString('utf8');
    if (this._buf.length > 16 * 1024 * 1024) {
      // защита от сервера-скотобоба: буфер без переводов строк растёт бесконечно
      this._buf = this._buf.slice(-1024 * 1024);
      this.warn(`[mcp:${this.name}] буфер stdout обрезан (сервер шлёт аномально длинные строки)\n`);
    }
    let nl;
    while ((nl = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, nl).trim();
      this._buf = this._buf.slice(nl + 1);
      if (!line) continue;
      this._handleLine(line);
    }
  }

  _handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      // Битый JSON от сервера: честный warn, строку пропускаем. Запрос, на который
      // она отвечала, отработает по таймауту — луп не падает (требование P3.1).
      this.warn(`[mcp:${this.name}] битый JSON от сервера (пропущено): ${maskSecrets(line.slice(0, 200))}\n`);
      return;
    }
    const id = msg && msg.id;
    if (id === undefined || id === null) {
      // Уведомления и серверные запросы (sampling/roots) — на MVP не поддерживаем.
      if (msg && msg.method) this.warn(`[mcp:${this.name}] сообщение от сервера проигнорировано: ${msg.method}\n`);
      return;
    }
    const p = this._pending.get(id);
    if (!p) {
      this.warn(`[mcp:${this.name}] ответ без активного запроса (id=${id}) — пропущен\n`);
      return;
    }
    this._pending.delete(id);
    clearTimeout(p.timer);
    if (msg.error) {
      const em = (msg.error && msg.error.message) || JSON.stringify(msg.error).slice(0, 200);
      p.reject(new McpError('protocol', `сервер «${this.name}» вернул ошибку по «${p.method}»: ${maskSecrets(String(em))}`));
    } else {
      p.resolve(msg.result);
    }
  }

  _request(method, params, timeoutMs = this.timeoutMs) {
    if (this.isDead || this.status === 'disabled') {
      return Promise.reject(new McpError('unavailable', `сервер «${this.name}» недоступен (статус: ${this.status}${this._exitDetail ? `: ${this._exitDetail}` : ''})`));
    }
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new McpError('unavailable', `сервер «${this.name}» недоступен (нет stdin-канала)`));
    }
    const id = ++this._lastId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        // Таймаут не убивает сервер (может восстановиться); каждый следующий вызов
        // честно отработает по таймауту. Зависший сервер — ресурс, см. риски P3.1.
        reject(new McpError('timeout', `таймаут MCP-сервера «${this.name}» (${timeoutMs} мс) на «${method}»`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this._pending.set(id, { resolve, reject, timer, method });
      this._write({ jsonrpc: '2.0', id, method, params });
    });
  }

  _notify(method, params) {
    this._write({ jsonrpc: '2.0', method, params });
  }

  _write(obj) {
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n', 'utf8');
    } catch (e) {
      // Канал уже мёртв — хендлеры exit/error добьют состояние.
      this._rejectAllPending(new McpError('server_exit', `сервер «${this.name}» недоступен для записи: ${e.message}`));
    }
  }

  _rejectAllPending(err) {
    for (const [, p] of this._pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this._pending.clear();
  }

  _kill() {
    return new Promise((resolve) => {
      const c = this.child;
      if (!c || c.exitCode !== null || c.signalCode !== null) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      c.once('exit', finish);
      try {
        c.kill('SIGTERM');
      } catch {
        finish();
        return;
      }
      const hard = setTimeout(() => {
        try { c.kill('SIGKILL'); } catch { /* уже мёртв */ }
        finish();
      }, 2000);
      if (hard.unref) hard.unref();
    });
  }

  /** Журнал вызова: локальный audit (всегда) + хаб-журнал (best-effort, тихо). */
  _journal({ tool, args, status, ms, error }) {
    const brief = argsBriefMasked(args);
    this.audit?.write({
      type: 'mcp_call',
      server: this.name,
      tool,
      args: brief,
      status,
      ms,
      ...(error ? { error: maskSecrets(String(error).slice(0, 200)) } : {}),
    });
    // Хаб: fail-soft и тихо — локальный аудит источник истины, шум в stderr на
    // каждый вызов не нужен (в отличие от pushSessionEnd, который зовётся один раз).
    if (this.hubCfg && hubEnabled(this.hubCfg)) {
      pushJournal(this.hubCfg, {
        session_id: (this.audit && this.audit.sessionId) || 'none',
        kind: 'mcp_call',
        summary: `mcp ${this.name}.${tool} → ${status} (${ms} мс)`.slice(0, 500),
        metrics: { server: this.name, tool, status, ms },
      }, { timeoutMs: 2000 }).catch(() => {});
    }
  }
}

/**
 * Собрать тулзы сервера в формат лупа: имена mcp__<server>__<tool>,
 * описание/схема из tools/list. Имена тулзов сервера санитизируются под
 * ограничения имён инструментов OpenAI ([A-Za-z0-9_-]).
 */
export function buildMcpTools(srv) {
  return (srv.tools || []).map((t) => {
    const rawName = String((t && t.name) || '');
    const safeTool = rawName.replace(/[^A-Za-z0-9_-]/g, '_') || 'tool';
    const schema = t && t.inputSchema && typeof t.inputSchema === 'object'
      ? t.inputSchema
      : { type: 'object', properties: {} };
    return {
      name: `mcp__${srv.name}__${safeTool}`,
      description: `[MCP:${srv.name}] ${String((t && t.description) || 'без описания')}`,
      parameters: schema,
      mcp: { server: srv.name, tool: rawName },
      async execute(args) {
        return srv.callTool(rawName, args || {});
      },
    };
  });
}

/**
 * Подключить MCP-серверы из конфига: валидация → спавн enabled-серверов (не более
 * limit одновременно) → tools/list → тулзы в формате лупа. Fail-soft по каждому
 * серверу: ошибка одного не мешает другим (честный warn + запись в errors).
 * @returns {Promise<{servers: McpServer[], tools: object[], errors: string[]}>}
 */
export async function connectMcpServers(cfg, deps = {}) {
  const { audit = null, hubCfg = null, warn = () => {} } = deps;
  const v = validateMcpConfig(cfg);
  const out = { servers: [], tools: [], errors: [...v.errors] };
  if (v.errors.length) return out; // CLI валидирует до старта; прямой API — пусть видит ошибки

  let spawned = 0;
  for (const spec of v.servers) {
    const srv = new McpServer(spec, { audit, hubCfg, warn });
    if (!spec.enabled) {
      out.servers.push(srv); // status=disabled, не спавним
      continue;
    }
    if (spawned >= v.limit) {
      srv.status = 'skipped';
      warn(`[mcp] сервер «${spec.name}» пропущен: достигнут лимит одновременных серверов (${v.limit}, mcp.maxConcurrentServers)\n`);
      out.servers.push(srv);
      continue;
    }
    spawned++;
    try {
      await srv.connect();
      for (const t of buildMcpTools(srv)) out.tools.push(t);
    } catch (e) {
      out.errors.push(`сервер «${spec.name}»: ${e.message}`);
      warn(`[mcp] сервер «${spec.name}» не подключён: ${e.message} — его тулзы недоступны\n`);
    }
    out.servers.push(srv);
  }
  return out;
}
