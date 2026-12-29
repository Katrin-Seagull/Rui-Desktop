// read_page.mjs — P3.2: MCP-сервер чтения веб-страниц (тулз read_page).
//
// Цепочка (план P3, этап P3.2):
//   1. валидация URL — fail-closed (паттерн Cage): только http/https, без userinfo,
//      приватные/служебные IP запрещены (IP-литералы И разрешённые DNS-адреса),
//      опциональный allowlist доменов из конфига;
//   2. загрузка HTML — fetch с ручным прохождением редиректов (каждый hop
//      валидируется заново — защита от SSRF через редирект), таймаут, лимит размера;
//   3. статичное извлечение — trafilatura (python-воркер extract_static.py,
//      HTML через stdin → Markdown через stdout);
//   4. если извлечение пусто/не удалось и браузер включён в конфиге —
//      agent-browser (open → snapshot → close) как резервный источник текста;
//   5. последний рубеж — базовое очистка тегов на месте (метод basic, честно помечен).
//
// Выход — Markdown + строка метаданных (url, title, method, http, chars, tokens≈).
//
// Конфиг: HARNESS_TOOLS_CONFIG (путь к JSON) или tools.config.json рядом со скриптом.
// Секции readPage/browser — см. tools.config.json. Python-интерпретатор:
// env HARNESS_PYTHON (ставится в mcpServers[].env харнесса) → python.command конфига
// → python3/python в PATH.
//
// Безопасность:
//  - allowlist доменов и корни путей НЕ принимаются в аргументах тулза (аргументы
//    приходят от модели) — только из файла конфига;
//  - приватные сети — отказ и до DNS-разрешения (fail-closed): если хоть один адрес
//    хоста приватный — отказ; остаточный риск DNS-rebinding (TOCTOU между проверкой
//    и fetch) зафиксирован в отчёте P3.2 — для локального харнесса приемлем;
//  - секреты: заголовки запроса не логируются; тело страницы — данные, не секреты.

import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMcpServer, serve, ToolError } from './mcp-stdio-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------- конфиг ----------

function loadConfig() {
  const p = process.env.HARNESS_TOOLS_CONFIG || path.join(__dirname, 'tools.config.json');
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return {}; // нет конфига — дефолты (fail-closed: allowlist пуст = все публичные домены, private拒绝 включён)
  }
}

const CFG = loadConfig();
const RP = CFG.readPage || {};

function pythonCommand() {
  if (process.env.HARNESS_PYTHON) return process.env.HARNESS_PYTHON;
  if (CFG.python && CFG.python.command) return CFG.python.command;
  return process.platform === 'win32' ? 'python' : 'python3';
}

// ---------- валидация URL (чистые функции, экспортируются для тестов) ----------

/** Приватный/служебный IPv4 или IPv6? (отказ: loopback, private, link-local, CGNAT, multicast, reserved, TEST-NET) */
export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    const [a, b] = p;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local (и 169.254.169.254 — cloud metadata!)
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
    if (a === 192 && b === 0 && p[2] === 0) return true; // 192.0.0/24
    if (a === 192 && b === 0 && p[2] === 2) return true; // TEST-NET-1 192.0.2/24
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 benchmarking
    if (a === 198 && b === 51 && p[2] === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && p[2] === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // multicast + reserved + 255.255.255.255
    return false;
  }
  if (net.isIPv6(ip)) {
    let h = ip.toLowerCase();
    // IPv4-mapped (::ffff:1.2.3.4) и compat-виды — проверяем v4-часть
    const m4 = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (m4) return isPrivateIp(m4[1]);
    if (h === '::' || h === '::1') return true; // unspecified, loopback
    const first = parseInt(h.split(':')[0] || '0', 16);
    if (Number.isNaN(first)) return true; // странности — отказ
    if ((first & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
    if (h.startsWith('64:ff9b:') || h.startsWith('64:ff9b:1:')) return true; // NAT64
    return false;
  }
  return true; // не IP — пусть решает вызывающий (DNS); на всякий случай отказ
}

/**
 * Валидация URL страницы (синхронная, чистая часть проверки).
 * @returns {{ok:true, url:string, hostname:string} | {ok:false, error:string}}
 */
export function validatePageUrl(rawUrl, cfg = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { ok: false, error: 'url: пустая строка' };
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: `url: не разбирается как URL (${rawUrl.trim().slice(0, 80)})` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `url: схема «${u.protocol.replace(':', '')}» не разрешена (только http/https)` };
  }
  if (u.username || u.password) return { ok: false, error: 'url: userinfo (user:pass@host) не разрешён' };
  const hostname = u.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) return { ok: false, error: 'url: пустой хост' };
  const allow = Array.isArray(cfg.allowedDomains) ? cfg.allowedDomains.map((d) => String(d).toLowerCase().replace(/^\./, '')) : [];
  if (allow.length) {
    const h = hostname.toLowerCase();
    const allowed = allow.some((d) => h === d || h.endsWith('.' + d));
    if (!allowed) return { ok: false, error: `url: домен «${hostname}» не в allowlist (${allow.join(', ')})` };
  }
  if (net.isIP(hostname) && isPrivateIp(hostname)) {
    return { ok: false, error: `url: приватный/служебный IP «${hostname}» запрещён` };
  }
  return { ok: true, url: u.href, hostname };
}

/** DNS-проверка хоста: любой приватный адрес в ответах → отказ (fail-closed). */
export async function resolveAndCheckHost(hostname, { denyPrivate = true } = {}) {
  if (!denyPrivate) return { ok: true };
  if (net.isIP(hostname)) return isPrivateIp(hostname) ? { ok: false, error: `host: приватный IP «${hostname}» запрещён` } : { ok: true };
  let addrs;
  try {
    addrs = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch (e) {
    return { ok: false, error: `host: DNS не разрешил «${hostname}» (${e.code || e.message})` };
  }
  if (!addrs.length) return { ok: false, error: `host: DNS не вернул адресов для «${hostname}»` };
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      return { ok: false, error: `host: «${hostname}» разрешается в приватный/служебный адрес ${a.address} — отказ (fail-closed)` };
    }
  }
  return { ok: true };
}

// ---------- загрузка ----------

/** Ручное прохождение редиректов: каждый hop валидируется (SSRF-защита). */
async function fetchWithRedirects(startUrl, cfg) {
  const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 20000;
  const maxBytes = Number(cfg.maxBytes) > 0 ? Number(cfg.maxBytes) : 5 * 1024 * 1024;
  const maxRedirects = Number(cfg.maxRedirects) > 0 ? Number(cfg.maxRedirects) : 5;
  let url = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url, {
        signal: ctrl.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': 'rui-harness-read-page/0.1 (local agent harness)',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });
    } catch (e) {
      clearTimeout(timer);
      const reason = e.name === 'AbortError' ? `таймаут ${timeoutMs} мс` : (e.cause && e.cause.message) || e.message;
      throw new ToolError(`загрузка не удалась (${url}): ${reason}`, 'fetch_failed');
    }
    clearTimeout(timer);
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      let next;
      try {
        next = new URL(res.headers.get('location'), url).href;
      } catch {
        throw new ToolError(`редирект с некорректным Location на ${url}`, 'redirect_failed');
      }
      const v = validatePageUrl(next, cfg);
      if (!v.ok) throw new ToolError(`редирект на ${next}: ${v.error}`, 'redirect_blocked');
      if (cfg.denyPrivateNetworks !== false) {
        const chk = await resolveAndCheckHost(v.hostname, { denyPrivate: true });
        if (!chk.ok) throw new ToolError(`редирект на ${next}: ${chk.error}`, 'redirect_blocked');
      }
      url = next;
      continue;
    }
    // Тело с лимитом размера.
    const chunks = [];
    let total = 0;
    let overflow = false;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          overflow = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    }
    if (overflow) throw new ToolError(`страница больше лимита ${maxBytes} байт — отказ`, 'too_large');
    const buf = Buffer.concat(chunks);
    const html = buf.toString('utf8');
    if (res.status >= 400) {
      throw new ToolError(`HTTP ${res.status} для ${url}`, 'http_error');
    }
    return { url, status: res.status, contentType: res.headers.get('content-type') || '', html, bytes: buf.length };
  }
  throw new ToolError(`слишком много редиректов (> ${maxRedirects}) для ${startUrl}`, 'too_many_redirects');
}

// ---------- извлечение ----------

function runProcess(cmd, args, { stdinData, timeoutMs } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      // PYTHONIOENCODING/PYTHONUTF8 — stdin/stdout python-воркеров строго UTF-8:
      // на Windows консольная кодировка (cp1251) иначе ломает кириллицу в обе стороны.
      child = spawn(cmd, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
    } catch (e) {
      resolve({ ok: false, code: null, out: '', err: `spawn: ${e.message}` });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const finish = (r) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* уже мёртв */ }
      finish({ ok: false, code: null, out, err: err || `таймаут ${timeoutMs} мс` });
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      finish({ ok: false, code: null, out, err: err || `spawn error: ${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ ok: code === 0, code, out, err });
    });
    if (stdinData !== undefined && stdinData !== null) {
      try { child.stdin.write(stdinData); } catch { /* процесс мог умереть */ }
    }
    try { child.stdin.end(); } catch { /* noop */ }
  });
}

/** Запуск python-воркера trafilatura: HTML на stdin → Markdown на stdout. */
async function runTrafilatura(html, cfg) {
  const script = path.join(__dirname, 'extract_static.py');
  const timeoutMs = Number(cfg.pythonTimeoutMs) > 0 ? Number(cfg.pythonTimeoutMs) : 30000;
  return runProcess(pythonCommand(), [script], { stdinData: html, timeoutMs });
}

/** Резерв: agent-browser (open → snapshot → close). Текст snapshot — уже почти Markdown. */
async function runBrowserSnapshot(url, browserCfg, globalTimeoutMs) {
  const cmd = browserCfg && browserCfg.command;
  if (!cmd || typeof cmd !== 'string') return { ok: false, err: 'browser.command не задан в конфиге' };
  const baseArgs = Array.isArray(browserCfg.args) ? browserCfg.args.map(String) : [];
  const t = Number(browserCfg.timeoutMs) > 0 ? Number(browserCfg.timeoutMs) : 30000;
  const open = await runProcess(cmd, [...baseArgs, 'open', url], { timeoutMs: t });
  if (!open.ok) return { ok: false, err: `open: ${open.err || `код ${open.code}`}`.slice(0, 300) };
  const snap = await runProcess(cmd, [...baseArgs, 'snapshot'], { timeoutMs: t });
  await runProcess(cmd, [...baseArgs, 'close'], { timeoutMs: 10000 }).catch(() => {}); // best-effort
  if (!snap.ok) return { ok: false, err: `snapshot: ${snap.err || `код ${snap.code}`}`.slice(0, 300) };
  return { ok: true, text: snap.out };
}

/** Последний рубеж: грубая очистка HTML на месте (без зависимостей). Честно помечается методом basic. */
export function basicExtract(html) {
  let s = String(html || '');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
  return s;
}

export function extractTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return '';
  return m[1].replace(/\s+/g, ' ').trim().slice(0, 200);
}

function estimateTokens(chars) {
  return Math.ceil(chars / 3); // грубая оценка (смешанная кириллица/латиница); помечено «≈»
}

function formatMeta(meta) {
  const parts = [`url=${meta.url}`];
  if (meta.title) parts.push(`title=${JSON.stringify(meta.title)}`);
  parts.push(`method=${meta.method}`, `http=${meta.http}`, `bytes=${meta.bytes}`, `chars=${meta.chars}`, `tokens≈${meta.tokens}`);
  if (meta.note) parts.push(`note=${JSON.stringify(meta.note.slice(0, 200))}`);
  return parts.join(' ');
}

// ---------- тулз ----------

async function handleReadPage(args) {
  const rawUrl = args && args.url;
  const maxCharsCfg = Number(RP.maxChars) > 0 ? Number(RP.maxChars) : 20000;
  let maxChars = maxCharsCfg;
  if (args && args.maxChars !== undefined) {
    const n = Number(args.maxChars);
    if (Number.isFinite(n) && n > 0) maxChars = Math.min(Math.floor(n), maxCharsCfg);
  }

  const v = validatePageUrl(rawUrl, RP);
  if (!v.ok) throw new ToolError(v.error, 'invalid_url');

  if (RP.denyPrivateNetworks !== false) {
    const chk = await resolveAndCheckHost(v.hostname, { denyPrivate: true });
    if (!chk.ok) throw new ToolError(chk.error, 'private_network');
  }

  const page = await fetchWithRedirects(v.url, RP);
  const title = extractTitle(page.html);

  let text = '';
  let method = 'trafilatura';
  let note = '';

  const wp = await runTrafilatura(page.html, RP);
  if (wp.ok && wp.out.trim()) {
    text = wp.out.trim();
  } else {
    // Статичное извлечение не дало текста — пробуем браузер (если включён).
    const browser = RP.browser || {};
    if (browser.enabled) {
      const bs = await runBrowserSnapshot(v.url, browser, RP.timeoutMs);
      if (bs.ok && bs.text.trim()) {
        text = bs.text.trim();
        method = 'browser';
        note = `trafilatura: ${wp.code === 3 ? 'не установлен' : wp.code === 4 ? 'пусто' : `код ${wp.code}`}`;
      } else {
        note = `trafilatura: ${wp.code === 3 ? 'не установлен' : wp.code === 4 ? 'пусто' : `код ${wp.code}`}; browser: ${bs.err}`;
        const basic = basicExtract(page.html);
        if (basic.trim()) {
          text = basic;
          method = 'basic';
        } else {
          throw new ToolError(`извлечение не удалось: trafilatura (${wp.err || `код ${wp.code}`}), browser (${bs.err}), базовая очистка пуста`, 'no_extraction');
        }
      }
    } else {
      note = `trafilatura: ${wp.code === 3 ? 'не установлен (pip install trafilatura)' : wp.code === 4 ? 'пустой результат' : `код ${wp.code}: ${wp.err.slice(0, 150)}`}`;
      const basic = basicExtract(page.html);
      if (basic.trim()) {
        text = basic;
        method = 'basic';
      } else {
        throw new ToolError(`извлечение не удалось: ${note}; браузер в конфиге выключен (readPage.browser.enabled)`, 'no_extraction');
      }
    }
  }

  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + '\n\n[...текст обрезан по maxChars=' + maxChars + ']';
  }
  const meta = { url: v.url, title, method, http: page.status, bytes: page.bytes, chars: text.length, tokens: estimateTokens(text.length), note };
  return `[read_page] ${formatMeta(meta)}\n---\n${text}`;
}

// ---------- запуск ----------

const server = createMcpServer({
  name: 'read-page',
  version: '0.1.0',
  tools: [
    {
      name: 'read_page',
      description:
        'Прочитать веб-страницу и вернуть её текст в Markdown. Вход: url (http/https). ' +
        'Валидация fail-closed: приватные IP и служебные адреса запрещены, действует allowlist доменов из конфига сервера. ' +
        'Извлечение: trafilatura (статичный HTML), при пустом результате — браузер (agent-browser snapshot), затем базовая очистка. ' +
        'Выход: Markdown + строка метаданных [read_page] url=… title=… method=… chars=… tokens≈…',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL страницы (только http/https)' },
          maxChars: { type: 'number', description: 'Максимум символов текста в ответе (не больше конфига)' },
        },
        required: ['url'],
      },
      handler: handleReadPage,
    },
  ],
});

// Запуск только если файл запущен напрямую (импорт в тестах — без readline-петли).
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  serve(server);
}