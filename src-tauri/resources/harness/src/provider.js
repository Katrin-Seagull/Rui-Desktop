// provider.js — OpenAI-совместимый клиент (chat/completions + tools + SSE-стрим).
// Zero-dependency: только встроенный fetch. Ретраи на 5xx/timeout, маскировка секретов в ошибках.

import { maskSecrets } from './safety.js';
// Этап 1: авто-сбор ошибок (fail-open; no-op до initTelemetry).
import { telemetryReport, telemetryBreadcrumb } from './telemetry.js';

export class ProviderError extends Error {
  constructor(message, { status, body, retryable } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.body = body;
    this.retryable = !!retryable;
  }
}

export class Provider {
  /**
   * @param {object} cfg — запись провайдера из config.json
   * @param {string} apiKey — уже разрешённый ключ (см. resolveApiKey)
   */
  constructor(cfg, apiKey) {
    this.name = cfg.displayName || cfg.model || 'provider';
    this.baseURL = String(cfg.baseURL).replace(/\/+$/, '');
    this.apiKey = apiKey || '';
    this.model = cfg.model;
    this.defaultStream = cfg.stream !== false;
    this.timeoutMs = cfg.timeoutMs || 300000;
  }

  headers() {
    const h = { 'content-type': 'application/json' };
    if (this.apiKey) h['authorization'] = `Bearer ${this.apiKey}`;
    return h;
  }

  /**
   * Один запрос к модели.
   * @param {Array} messages — история (system/user/assistant/tool)
   * @param {object} opts — {tools, maxTokens, temperature, top_p, stream, onDelta, onReasoning, signal}
   * @returns {Promise<{content, toolCalls, usage, finishReason, raw}>}
   */
  async chat(messages, opts = {}) {
    const stream = opts.stream ?? this.defaultStream;
    const body = {
      model: this.model,
      messages,
      stream: !!stream,
    };
    if (stream) {
      // vLLM/LiteLLM отдают usage в последнем чанке только с этой опцией.
      body.stream_options = { include_usage: true };
    }
    if (opts.tools?.length) body.tools = opts.tools;
    body.max_tokens = opts.maxTokens || undefined;
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    // A3(b): top_p из секции sampling хаба (если задан) — в тело запроса.
    if (opts.top_p !== undefined) body.top_p = opts.top_p;

    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return stream
          ? await this._chatStream(body, opts)
          : await this._chatOnce(body, opts);
      } catch (e) {
        lastErr = e;
        // P3.4: отмена пользователем («стоп» через AbortSignal) — не ретраим: повтор
        // уже отменённого запроса бессмысленен и задерживает останов. Таймауты (внутренний
        // ctrl в _fetch, не opts.signal) ретраятся как прежде.
        if (opts.signal && opts.signal.aborted) throw e;
        const retryable = e instanceof ProviderError ? e.retryable : true;
        if (!retryable || attempt === 1) throw e;
        await sleep(1500 * (attempt + 1));
      }
    }
    throw lastErr;
  }

  async _chatOnce(body, opts) {
    const { res, text } = await this._post(body, opts);
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      telemetryReport({ source: 'cli', component: 'provider', error_type: 'bad_json', message: `Невалидный JSON от провайдера (status ${res.status})` });
      throw new ProviderError(`Невалидный JSON от провайдера: ${maskSecrets(text.slice(0, 300))}`, { status: res.status });
    }
    if (!res.ok) {
      const msg = json?.error?.message || text.slice(0, 300);
      telemetryReport({ source: 'cli', component: 'provider', error_type: 'http_' + res.status, message: `Провайдер ${res.status}` });
      telemetryBreadcrumb('provider:http:' + res.status);
      throw new ProviderError(`Провайдер ${res.status}: ${maskSecrets(msg)}`, {
        status: res.status,
        body: msg,
        retryable: res.status >= 500 || res.status === 429,
      });
    }
    const choice = json?.choices?.[0];
    if (!choice) {
      telemetryReport({ source: 'cli', component: 'provider', error_type: 'empty_response', message: 'Пустой ответ провайдера (нет choices)' });
      throw new ProviderError('Пустой ответ провайдера (нет choices)', { body: text.slice(0, 200) });
    }
    // Этап 4: reasoning (thinking) — отдельный канал. OpenAI-совместимые API отдают его
    // в choice.message.reasoning или choice.message.reasoning_content. Не-стрим: один
    // вызов onReasoning на весь текст; delta-стрим не затрагивается.
    const reasoningOnce = choice.message?.reasoning ?? choice.message?.reasoning_content;
    if (typeof reasoningOnce === 'string' && reasoningOnce && opts.onReasoning) {
      opts.onReasoning(reasoningOnce);
    }
    return {
      content: choice.message?.content || '',
      toolCalls: normalizeToolCalls(choice.message?.tool_calls),
      usage: json.usage || null,
      finishReason: choice.finish_reason || null,
      raw: json,
    };
  }

  async _chatStream(body, opts) {
    const res = await this._fetch(body, opts);
    if (!res.ok) {
      const text = await safeText(res);
      let msg = text.slice(0, 300);
      try { msg = JSON.parse(text)?.error?.message || msg; } catch {}
      telemetryReport({ source: 'cli', component: 'provider', error_type: 'http_' + res.status, message: `Провайдер ${res.status} (stream)` });
      telemetryBreadcrumb('provider:http:' + res.status);
      throw new ProviderError(`Провайдер ${res.status}: ${maskSecrets(msg)}`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      });
    }
    if (!res.body) {
      telemetryReport({ source: 'cli', component: 'provider', error_type: 'no_stream_body', message: 'Стрим без тела (res.body=null)' });
      throw new ProviderError('Стрим без тела (res.body=null)');
    }

    let content = '';
    const toolCallAcc = new Map(); // index -> {id, name, args}
    let usage = null;
    let finishReason = null;
    let reasoning = ''; // Этап 4: аккумулятор reasoning (отдельно от content)

    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let ev;
        try { ev = JSON.parse(payload); } catch { continue; }
        if (ev.usage) usage = ev.usage;
        const delta = ev.choices?.[0]?.delta;
        if (ev.choices?.[0]?.finish_reason) finishReason = ev.choices[0].finish_reason;
        if (!delta) continue;
        if (typeof delta.content === 'string' && delta.content) {
          content += delta.content;
          opts.onDelta?.(delta.content);
        }
        // Этап 4: reasoning-дельты (delta.reasoning / delta.reasoning_content — форматы
        // OpenAI-совместимых API). Идут отдельным каналом onReasoning; delta-стрим
        // (onDelta/content) не затрагивается и не ломается.
        const reasoningDelta = delta.reasoning ?? delta.reasoning_content;
        if (typeof reasoningDelta === 'string' && reasoningDelta) {
          reasoning += reasoningDelta;
          opts.onReasoning?.(reasoningDelta);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const acc = toolCallAcc.get(idx) || { id: '', name: '', args: '' };
            if (tc.id) acc.id = tc.id;
            if (tc.function?.name) acc.name += tc.function.name;
            if (tc.function?.arguments) acc.args += tc.function.arguments;
            toolCallAcc.set(idx, acc);
          }
        }
      }
    }
    return {
      content,
      // Этап 4: накопленный reasoning (если провайдер его отдавал) — для отладки/журнала.
      reasoning: reasoning || null,
      // Аккумулятор плоский {id,name,args} — конвертируем в форму OpenAI до нормализации.
      toolCalls: normalizeToolCalls(
        [...toolCallAcc.values()]
          .filter(t => t.name || t.args)
          .map(t => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.args } })),
      ),
      usage,
      finishReason,
      raw: null,
    };
  }

  async _post(body, opts) {
    const res = await this._fetch(body, opts);
    const text = await safeText(res);
    return { res, text };
  }

  async _fetch(body, opts) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    opts.signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
    try {
      return await fetch(`${this.baseURL}/v1/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (e.name === 'AbortError') {
        throw new ProviderError(`Таймаут провайдера (${this.timeoutMs} мс) или отмена`, { retryable: true });
      }
      // e.cause у «fetch failed» несёт код (ECONNREFUSED, ENOTFOUND…) — прокидываем
      // (находка N4 раунда 2: без него «Сеть недоступна» не говорит, что именно не так).
      const cause = e.cause?.code || e.cause?.message || '';
      telemetryReport({ source: 'cli', component: 'provider', error_type: 'network', message: `Сеть/провайдер недоступен: ${cause || e.message}` });
      throw new ProviderError(`Сеть/провайдер недоступен: ${maskSecrets(e.message)}${cause ? ` (${cause})` : ''}`, { retryable: true });
    } finally {
      clearTimeout(timer);
    }
  }
}

function normalizeToolCalls(tcs) {
  if (!Array.isArray(tcs) || tcs.length === 0) return null;
  return tcs.map((tc, i) => ({
    id: tc.id || `call_${i}`,
    type: 'function',
    function: {
      name: tc.function?.name || tc.name || '',
      arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments || {}),
    },
  }));
}

async function safeText(res) {
  try { return await res.text(); } catch { return ''; }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/**
 * Hot-reload (Этап 5): применить новый cfg/ключ к СУЩЕСТВУЮЩЕМУ экземпляру Provider.
 * Лупы держат ссылку на тот же объект — мутируем поля на месте, перезапуск не нужен.
 * Вызывает демон из POST /api/settings и POST /api/model. Ключ НЕ логируется.
 * @param {Provider} provider — существующий экземпляр
 * @param {object} cfg — обновлённая запись провайдера из config.json
 * @param {string} apiKey — уже разрешённый ключ (см. resolveApiKey / secrets.json)
 */
export function applyProviderUpdate(provider, cfg, apiKey) {
  provider.name = cfg.displayName || cfg.model || 'provider';
  provider.baseURL = String(cfg.baseURL || '').replace(/\/+$/, '');
  provider.apiKey = apiKey || '';
  provider.model = cfg.model;
  provider.defaultStream = cfg.stream !== false;
  provider.timeoutMs = cfg.timeoutMs || 300000;
}

/**
 * Разрешение API-ключа: env → файл-референс (тот же источник, что и у DSH:
 * ~/.dsh/.credentials.yaml, секция refs). Ключ никогда не логируется.
 * Этап 5: плюс литеральный cfg.apiKey (последний приоритет: env → файл → literal).
 * Литеральный ключ в config.json не кладётся (демон пишет его в secrets.json —
 * см. daemon.js), но ручная запись поддерживается и здесь.
 * Мини-парсер: только refs-секция плоского YAML (без зависимостей).
 */
export function resolveApiKey(cfg, { env = process.env, fsRead } = {}) {
  if (cfg.apiKeyEnv && env[cfg.apiKeyEnv]) return env[cfg.apiKeyEnv];
  if (cfg.apiKeyFile && cfg.apiKeyRef && fsRead) {
    try {
      const text = fsRead(cfg.apiKeyFile);
      const inRefs = text.split(/^refs:\s*$/m)[1] || '';
      const m = inRefs.match(new RegExp(`^\\s+${cfg.apiKeyRef}:\\s*(.+)$`, 'm'));
      if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    } catch { /* файла нет — без ключа */ }
  }
  // Этап 5: литеральный apiKey (приоритет ниже env и файла-референса).
  if (cfg.apiKey && typeof cfg.apiKey === 'string' && cfg.apiKey.trim()) return cfg.apiKey;
  return '';
}
