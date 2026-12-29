// hub.js — интеграция с ai-hub (P1 A3v1, план «хаб = пульт харнесса», этап A3(a)).
//
// Хаб хранит конфиг rui-harness и принимает журнал сессий. Харнесс:
//   1. при старте тянет конфиг (GET /hub/harness/config) и мержит секции поверх
//      локального config.json В РАНТАЙМ-НАСТРОЙКАХ (файл на диске не пишется);
//   2. при завершении сессии пушит запись журнала (POST /hub/harness/journal).
//
// Всё — fail-open: хаб недоступен / 401 / таймаут / битое тело → одна строка
// предупреждения в stderr, харнесс работает с локальным конфигом. Zero npm deps:
// глобальный fetch + AbortSignal.timeout (Node >= 17.3; проект требует Node >= 22).

import net from 'node:net';
import { spawn as nodeSpawn } from 'node:child_process';

// Секции конфига, которые хаб отдаёт и харнесс мержит (зеркало harness_router.SECTIONS
// на сервере и config.template.json).
const HUB_SECTIONS = ['provider', 'sampling', 'tools', 'prompts', 'budget'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function trimSlashes(url) {
  return String(url).replace(/\/+$/, '');
}

function authHeaders(hubCfg) {
  const headers = { Accept: 'application/json' };
  if (hubCfg.token && typeof hubCfg.token === 'string') {
    headers.Authorization = `Bearer ${hubCfg.token}`;
  }
  return headers;
}

/**
 * Смержить секции хаба поверх локального конфига (рантайм-копия; оригинал не мутируется).
 *Plain-объекты — shallow merge (ключи хаба приоритетнее локальных), массивы и скаляры — replace.
 * Секции, которых нет в ответе хаба, остаются локальными.
 */
export function mergeSections(localCfg, hubConfig) {
  const out = { ...localCfg };
  for (const key of HUB_SECTIONS) {
    if (!Object.prototype.hasOwnProperty.call(hubConfig, key)) continue;
    const hubVal = hubConfig[key];
    const localVal = out[key];
    out[key] = isPlainObject(hubVal) && isPlainObject(localVal) ? { ...localVal, ...hubVal } : hubVal;
  }
  return out;
}

/** GET {url}/hub/harness/config (Bearer, таймаут). Бросает на сети/HTTP/битом теле. */
export async function pullConfig(hubCfg, { timeoutMs = 5000, fetchImpl } = {}) {
  const doFetch = fetchImpl || fetch;
  const headers = authHeaders(hubCfg);
  const res = await doFetch(`${trimSlashes(hubCfg.url)}/hub/harness/config`, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
  const body = await res.json();
  if (!isPlainObject(body) || !isPlainObject(body.config)) {
    throw new Error('битое тело ответа (нет объекта config)');
  }
  return body.config;
}

/** POST {url}/hub/harness/journal (Bearer, таймаут). Best-effort: бросает при неудаче. */
export async function pushJournal(hubCfg, entry, { timeoutMs = 5000, fetchImpl } = {}) {
  const doFetch = fetchImpl || fetch;
  const headers = { ...authHeaders(hubCfg), 'Content-Type': 'application/json' };
  const res = await doFetch(`${trimSlashes(hubCfg.url)}/hub/harness/journal`, {
    method: 'POST',
    headers,
    body: JSON.stringify(entry),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
  return res.json().catch(() => ({}));
}

/** Хаб настроен и включён: hub.url — непустая строка. */
export function hubEnabled(cfg) {
  const hub = cfg && cfg.hub;
  return !!(hub && typeof hub.url === 'string' && hub.url.trim());
}

/**
 * A3(b): дефолты прод-движка — константы UI хаба (план P1). Фолбэк для полей секции,
 * когда секция есть, но поле отсутствует или не прошло валидацию. Сам по себе не применяется:
 * нет секции provider/sampling — харнесс работает на локальном конфиге без изменений.
 */
export const ENGINE_DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8081',
  model: 'Qwen3.5-9B-Q4_K_M',
  temperature: 0.7,
  top_p: 0.9,
  max_tokens: 4096,
};

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * A3(b): разрешение LLM-настроек из рантайм-конфига. Секции provider/sampling приходят с хаба
 * (mergeSections при старте) или могут быть прописаны локально. Валидация зеркалит хаб
 * (harness_router.validate_config): temperature 0..2, top_p 0..1, max_tokens целое 64..8192,
 * baseUrl http(s)-строка, model непустая строка. Невалидное поле — warn + дефолт движка, ран не роняет.
 * @returns {{provider: {baseUrl?: string, model?: string}, sampling: {temperature?: number, top_p?: number, maxTokens?: number}}}
 *          sampling заполняется ЦЕЛИКОМ только если секция sampling присутствует (иначе — провайдер сам решает).
 */
export function resolveLlmSettings(cfg, { warn } = {}) {
  const say = warn || (() => {});
  const out = { provider: {}, sampling: {} };
  const prov = cfg && cfg.provider;
  if (isPlainObject(prov)) {
    const bu = prov.baseUrl;
    if (typeof bu === 'string' && /^https?:\/\/\S+$/i.test(bu.trim())) out.provider.baseUrl = bu.trim();
    else say(`[hub] provider.baseUrl невалиден (${JSON.stringify(bu) ?? 'нет поля'}) — оставляю локальный baseURL\n`);
    const mo = prov.model;
    if (typeof mo === 'string' && mo.trim()) out.provider.model = mo.trim();
    else say(`[hub] provider.model невалиден (${JSON.stringify(mo) ?? 'нет поля'}) — оставляю локальную model\n`);
  }
  const samp = cfg && cfg.sampling;
  if (isPlainObject(samp)) {
    const t = samp.temperature;
    if (isNum(t) && t >= 0 && t <= 2) out.sampling.temperature = t;
    else {
      say(`[hub] sampling.temperature невалиден (${JSON.stringify(t) ?? 'нет поля'}, нужно число 0..2) — дефолт ${ENGINE_DEFAULTS.temperature}\n`);
      out.sampling.temperature = ENGINE_DEFAULTS.temperature;
    }
    const tp = samp.top_p;
    if (isNum(tp) && tp >= 0 && tp <= 1) out.sampling.top_p = tp;
    else {
      say(`[hub] sampling.top_p невалиден (${JSON.stringify(tp) ?? 'нет поля'}, нужно число 0..1) — дефолт ${ENGINE_DEFAULTS.top_p}\n`);
      out.sampling.top_p = ENGINE_DEFAULTS.top_p;
    }
    const mt = samp.max_tokens;
    if (Number.isInteger(mt) && mt >= 64 && mt <= 8192) out.sampling.maxTokens = mt;
    else {
      say(`[hub] sampling.max_tokens невалиден (${JSON.stringify(mt) ?? 'нет поля'}, нужно целое 64..8192) — дефолт ${ENGINE_DEFAULTS.max_tokens}\n`);
      out.sampling.maxTokens = ENGINE_DEFAULTS.max_tokens;
    }
  }
  return out;
}

/**
 * A3(b): применить provider-оверрайды (baseUrl/model) к активному провайдеру рантайм-конфига.
 * Мутирует ТОЛЬКО рантайм-копию (config.json на диске не пишется — принцип A3v1).
 * @returns {object|null} эффективный providerCfg
 */
export function applyProviderOverrides(cfg, resolved) {
  const pc = cfg && cfg.providers && cfg.providers[cfg.activeProvider];
  if (!pc) return null;
  const r = (resolved && resolved.provider) || {};
  if (r.baseUrl) pc.baseURL = r.baseUrl;
  if (r.model) pc.model = r.model;
  return pc;
}

/**
 * Config pull при старте CLI. Fail-open: ЛЮБАЯ ошибка (сеть/401/таймаут/битое тело) —
 * одна строка предупреждения в stderr (или в warn-колбэк) и локальный конфиг без изменений.
 * config.json на диске НЕ пишется — только рантайм-копия.
 * @returns {Promise<{cfg: object, pulled: boolean, sections: string[], error?: Error}>}
 */
export async function hubStartup(cfg, { timeoutMs = 5000, fetchImpl, warn } = {}) {
  if (!hubEnabled(cfg)) return { cfg, pulled: false, sections: [] };
  const hubCfg = cfg.hub;
  // A3(b): токен — из локального конфига (hub.token), в коде никогда. Нет токена — skip с warn,
  // без сетевого запроса (хаб его всё равно отклонит 401; skip честнее и не создаёт шум 401 в логах хаба).
  if (typeof hubCfg.token !== 'string' || !hubCfg.token.trim()) {
    const say = warn || ((s) => process.stderr.write(s));
    say(`[hub] hub.token не задан — интеграция с хабом пропущена (заполни hub.token в config.json)\n`);
    return { cfg, pulled: false, sections: [] };
  }
  try {
    const remote = await pullConfig(hubCfg, { timeoutMs, fetchImpl });
    const sections = HUB_SECTIONS.filter((k) => Object.prototype.hasOwnProperty.call(remote, k));
    return { cfg: mergeSections(cfg, remote), pulled: true, sections };
  } catch (e) {
    const say = warn || ((s) => process.stderr.write(s));
    say(`[hub] не удалось подтянуть конфиг с ${hubCfg.url}: ${e.message} — работаю с локальным config.json\n`);
    return { cfg, pulled: false, sections: [], error: e };
  }
}

/**
 * Push журнала при завершении сессии. Best-effort: ошибка (сеть/HTTP/таймаут) — тихий
 * warn в stderr и false; сессия/процесс не страдают.
 * @param {object} cfg — конфиг (с секцией hub); entry — {session_id, kind, summary, metrics}
 */
export async function pushSessionEnd(cfg, entry, { timeoutMs = 5000, fetchImpl, warn } = {}) {
  if (!hubEnabled(cfg)) return false;
  try {
    await pushJournal(cfg.hub, entry, { timeoutMs, fetchImpl });
    return true;
  } catch (e) {
    const say = warn || ((s) => process.stderr.write(s));
    say(`[hub] журнал сессии не отправлен: ${e.message}\n`);
    return false;
  }
}

/** Метрики сессии из UsageLedger: turns = вызовы модели, tokens = usage провайдера (fallback — оценка). */
export function sessionEndMetrics(ledger) {
  const l = ledger || {};
  const providerTokens = (l.promptTokens || 0) + (l.completionTokens || 0);
  return { turns: l.calls || 0, tokens: providerTokens || l.estimatedPromptTokens || 0 };
}

function defaultProbe(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(1500, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

function defaultSpawn(cmd, args, opts) {
  const child = nodeSpawn(cmd, args, opts);
  child.unref();
  return child;
}

/**
 * H1: self-managed SSH-туннель, когда hub.url смотрит в localhost (ПК → сервер через SSH:
 * на сервере uvicorn слушает только 127.0.0.1, а TLS-сертификат nginx — на домен, не на IP).
 * hub.url не localhost — noop (прямое подключение, TLS на стороне сервера).
 * localhost + hub.tunnel {sshHost, localPort, remoteHost?, remotePort?} — проб local-порта;
 * если порт не поднят, спавним `ssh -N -L local:remoteHost:remotePort sshHost` detached и ждём порт.
 * Fail-open: туннель не поднялся — warn, дальше pullConfig/pushJournal отработают как обычно
 * (fail-soft на локальный конфиг). deps инъектируются в тестах (probe/spawn/sleep/warn).
 * @returns {Promise<{needed: boolean, up: boolean, spawned: boolean, error?: string}>}
 */
export async function ensureHubTunnel(cfg, deps = {}) {
  const out = { needed: false, up: false, spawned: false };
  const hub = cfg && cfg.hub;
  if (!hub || typeof hub.url !== 'string' || !hub.url.trim()) return out;
  let host = '';
  let port = 0;
  try {
    const u = new URL(hub.url);
    host = u.hostname;
    port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  } catch {
    return out;
  }
  const localHosts = ['127.0.0.1', 'localhost', '::1'];
  if (!localHosts.includes(host)) return out;
  out.needed = true;
  const probe = deps.probe || defaultProbe;
  const warn = deps.warn || ((s) => process.stderr.write(s));
  const t = hub.tunnel;
  if (!isPlainObject(t)) {
    // localhost без конфига туннеля: порт мог быть поднят чем-то внешним — проверяем и молчим.
    out.up = await probe(host, port);
    if (!out.up) warn(`[hub] hub.url смотрит в localhost:${port}, но hub.tunnel не настроен и порт не отвечает — интеграция с хабом пропущена\n`);
    return out;
  }
  const localPort = Number(t.localPort) || port;
  if (await probe('127.0.0.1', localPort)) { out.up = true; return out; }
  const sshHost = typeof t.sshHost === 'string' && t.sshHost.trim() ? t.sshHost.trim() : 'veiro';
  const remoteHost = typeof t.remoteHost === 'string' && t.remoteHost.trim() ? t.remoteHost.trim() : '127.0.0.1';
  const remotePort = Number(t.remotePort) || 8092;
  const spawn = deps.spawn || defaultSpawn;
  try {
    spawn('ssh', ['-N', '-L', `${localPort}:${remoteHost}:${remotePort}`, sshHost], { detached: true, stdio: 'ignore' });
    out.spawned = true;
  } catch (e) {
    out.error = e.message;
    warn(`[hub] не удалось запустить SSH-туннель (${e.message}) — работаю с локальным config.json\n`);
    return out;
  }
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const waitMs = deps.waitMs === undefined ? 5000 : deps.waitMs;
  for (let waited = 0; waited < waitMs; waited += 500) {
    await sleep(500);
    if (await probe('127.0.0.1', localPort)) { out.up = true; return out; }
  }
  warn(`[hub] SSH-туннель до ${sshHost}:${remotePort} не поднялся за ${waitMs} мс — работаю с локальным config.json\n`);
  return out;
}
