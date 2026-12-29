// telemetry.js — Этап 1: автоматический сбор клиентских ошибок (rui-harness → ai-hub).
//
// СТРОГО fail-open: любая ошибка сети/HTTP/диска/таймаута — тихий warn в stderr (или молча),
// харнесс никогда не падает из-за телеметрии. Zero npm deps: глобальный fetch + AbortSignal.timeout.
//
// Что делает:
//   - маскирует перед отправкой: maskSecrets из safety.js + замена путей C:\Users\<Имя>\ → C:\Users\<USER>;
//   - кольцевой буфер breadcrumbs (последние 15 коротких системных событий, без текстов чатов);
//   - офлайн-очередь: при недоступном хабе до 50 репортов в audit/pending-errors.jsonl,
//     досылка при следующем старте (flushPending);
//   - rate-limit клиента: не более 10 отправок в минуту (сверх лимита — в офлайн-очередь);
//   - рубильник: cfg.telemetry.enabled (по умолчанию true; при false ничего не шлёт);
//   - client_id — анонимный хэш установки (hostname+user+cwd → sha256, 16 hex), без PII.
//
// Эндпоинт: POST {hub.url}/hub/telemetry/error (Bearer hub.token, тот же хаб, что и журнал сессий).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { maskSecrets } from './safety.js';

const MAX_BREADCRUMBS = 15;
const MAX_PENDING = 50;
const RATE_PER_MIN = 10;
const TIMEOUT_MS = 4000;

let inst = null; // синглтон: инициализируется один раз в cli.main()

/** Пути пользователя → C:\Users\<USER> (до maskSecrets, чтобы хэш-маски не ломали пути). */
function maskPaths(s) {
  return String(s ?? '').replace(/C:[\\/]Users[\\/][^\\/\s"']+/gi, 'C:\\Users\\<USER>');
}

/** Полная санитизация текста: пути + секреты. */
function sanitizeText(s) {
  return maskPaths(maskSecrets(String(s ?? '')));
}

/** Штатные отмены пользователем не репортим (AbortError/ABORT_ERR/имя с cancel). */
function isUserCancel(e) {
  if (!e) return false;
  const name = String(e.name || '');
  const code = String(e.code || '');
  return name === 'AbortError' || code === 'ABORT_ERR' || /abort|cancel/i.test(name);
}

export class Telemetry {
  /**
   * @param {object} cfg — конфиг харнесса (секции hub, telemetry)
   * @param {object} opts — {version, auditDir, timeoutMs, fetchImpl, warn, clientId}
   */
  constructor(cfg, opts = {}) {
    const t = (cfg && cfg.telemetry) || {};
    this.enabled = t.enabled !== false;
    this.hub = (cfg && cfg.hub) || {};
    this.timeoutMs = opts.timeoutMs || TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl || fetch;
    this.warn = opts.warn || ((s) => process.stderr.write(s));
    this.version = opts.version || '0.0.0';
    this.auditDir = opts.auditDir || path.join(process.cwd(), 'audit');
    this.pendingFile = path.join(this.auditDir, 'pending-errors.jsonl');
    this.clientId = opts.clientId || this._anonClientId();
    this.crumbs = [];
    this.rate = [];
    this.sent = 0;
    this.failed = 0;
    this.queued = 0;
  }

  /** Анонимный хэш установки: sha256(hostname|user|cwd), 16 hex. Без PII в открытом виде. */
  _anonClientId() {
    try {
      const raw = `${os.hostname()}|${os.userInfo().username}|${process.cwd()}`;
      return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
    } catch {
      return 'unknown';
    }
  }

  /** Системное событие в кольцевой буфер (короткое имя, без аргументов и текстов чатов). */
  breadcrumb(name) {
    if (!this.enabled) return;
    try {
      this.crumbs.push({ t: Date.now(), name: sanitizeText(name).slice(0, 120) });
      if (this.crumbs.length > MAX_BREADCRUMBS) this.crumbs.splice(0, this.crumbs.length - MAX_BREADCRUMBS);
    } catch {
      // буфер не должен ронять харнесс
    }
  }

  /** Клиентский rate-limit: 10 отправок в минуту. */
  _rateOk() {
    const now = Date.now();
    this.rate = this.rate.filter((t) => now - t < 60000);
    if (this.rate.length >= RATE_PER_MIN) return false;
    this.rate.push(now);
    return true;
  }

  /** Собрать и санитизировать payload репорта. */
  _payload(p) {
    const src = p && typeof p === 'object' ? p : {};
    const crumbs = Array.isArray(src.breadcrumbs) ? src.breadcrumbs : this.crumbs;
    return {
      error_id: src.error_id || 'ERR-' + crypto.randomBytes(3).toString('hex').toUpperCase(),
      client_id: this.clientId,
      source: src.source || 'cli',
      component: src.component || 'other',
      app_version: this.version,
      os: `${os.type()} ${os.release()} ${os.arch()}`.slice(0, 64),
      error_type: sanitizeText(src.error_type || 'Error').slice(0, 128),
      message: sanitizeText(src.message || '').slice(0, 500),
      stack: sanitizeText(src.stack || '').slice(0, 4000),
      breadcrumbs: crumbs
        .map((c) => sanitizeText(typeof c === 'string' ? c : (c && c.name) || '').slice(0, 200))
        .filter(Boolean)
        .slice(-MAX_BREADCRUMBS),
    };
  }

  /** Офлайн-очередь: до 50 строк в audit/pending-errors.jsonl (хвост свежее). */
  _enqueue(payload) {
    try {
      fs.mkdirSync(this.auditDir, { recursive: true });
      let lines = [];
      try {
        lines = fs.readFileSync(this.pendingFile, 'utf8').split('\n').filter(Boolean);
      } catch {
        // нет файла — начинаем с чистой очереди
      }
      lines.push(JSON.stringify(payload));
      if (lines.length > MAX_PENDING) lines = lines.slice(lines.length - MAX_PENDING);
      fs.writeFileSync(this.pendingFile, lines.join('\n') + '\n', 'utf8');
      this.queued++;
    } catch {
      // диск недоступен — репорт теряется, харнесс жив
    }
  }

  async _send(payload) {
    const url = `${String(this.hub.url || '').replace(/\/+$/, '')}/hub/telemetry/error`;
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (this.hub.token) headers.Authorization = `Bearer ${this.hub.token}`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json().catch(() => ({}));
  }

  /**
   * Отправить репорт ошибки. НИКОГДА не бросает: при неудаче — офлайн-очередь.
   * @param {object} p — {error?, source, component, error_type, message, stack, breadcrumbs?, error_id?}
   */
  async reportError(p) {
    if (!this.enabled) return { sent: false, reason: 'disabled' };
    if (isUserCancel(p && p.error)) return { sent: false, reason: 'user-cancel' };
    try {
      if (!this.hub.url) return { sent: false, reason: 'no-hub' };
      const payload = this._payload(p);
      if (!this._rateOk()) {
        this._enqueue(payload);
        return { sent: false, reason: 'rate-limit-queued' };
      }
      const out = await this._send(payload);
      this.sent++;
      return { sent: true, ...out };
    } catch (e) {
      this.failed++;
      this._enqueue(this._payload(p));
      return { sent: false, reason: 'queued', error: String((e && e.message) || e) };
    }
  }

  /** Синхронный fire-and-forget для перехватчиков (никогда не бросает). */
  reportCritical(p) {
    try {
      this.reportError(p).catch(() => {});
    } catch {
      // телеметрия не роняет харнесс
    }
  }

  /** Досылка офлайн-очереди при старте. Возвращает число досланных репортов. */
  async flushPending() {
    if (!this.enabled) return { flushed: 0 };
    let lines = [];
    try {
      lines = fs.readFileSync(this.pendingFile, 'utf8').split('\n').filter(Boolean);
    } catch {
      return { flushed: 0 };
    }
    if (!lines.length || !this.hub.url) return { flushed: 0 };
    let flushed = 0;
    const rest = [];
    for (const line of lines) {
      let payload;
      try {
        payload = JSON.parse(line);
      } catch {
        continue; // битая строка — выбрасываем молча
      }
      if (!this._rateOk()) {
        rest.push(line);
        continue;
      }
      try {
        await this._send(payload);
        flushed++;
      } catch {
        rest.push(line); // хаб всё ещё недоступен — оставляем в очереди
      }
    }
    try {
      if (rest.length) fs.writeFileSync(this.pendingFile, rest.join('\n') + '\n', 'utf8');
      else fs.rmSync(this.pendingFile, { force: true });
    } catch {
      // не смогли переписать очередь — не страшно
    }
    return { flushed };
  }
}

/** Инициализация синглтона (вызывается один раз из cli.main после загрузки конфига). */
export function initTelemetry(cfg, opts) {
  inst = new Telemetry(cfg, opts);
  return inst;
}

/** Текущий синглтон (или null, если не инициализирован). */
export function getTelemetry() {
  return inst;
}

/** Fire-and-forget репорт критической ошибки из перехватчиков (mcp/provider/loop). */
export function telemetryReport(p) {
  if (inst) inst.reportCritical(p);
}

/** Системное событие в breadcrumbs (без аргументов и текстов чатов). */
export function telemetryBreadcrumb(name) {
  if (inst) inst.breadcrumb(name);
}

/**
 * Глобальные перехватчики: uncaughtException / unhandledRejection.
 * uncaughtException: репортим и завершаемся как обычно (краш-семантика сохраняется);
 * unhandledRejection: репортим и живём дальше (штатное поведение Node не меняем).
 */
export function installGlobalHandlers(tel) {
  const t = tel || inst;
  if (!t) return;
  process.on('uncaughtException', (e) => {
    try {
      t.reportError({
        source: 'cli',
        component: 'other',
        error_type: (e && e.name) || 'Error',
        message: (e && e.message) || String(e),
        stack: (e && e.stack) || '',
      }).catch(() => {});
    } catch {
      // репорт не должен мешать крашу
    }
    try {
      process.stderr.write(`\n[telemetry] uncaughtException: ${((e && e.message) || e)}\n`);
    } catch {
      // stderr недоступен — молча
    }
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 50).unref();
  });
  process.on('unhandledRejection', (reason) => {
    try {
      const e = reason instanceof Error ? reason : new Error(String(reason));
      t.reportError({
        source: 'cli',
        component: 'other',
        error_type: e.name,
        message: e.message,
        stack: e.stack || '',
      }).catch(() => {});
    } catch {
      // молча
    }
  });
}