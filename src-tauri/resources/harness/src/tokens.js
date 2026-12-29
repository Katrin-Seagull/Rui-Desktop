// tokens.js — токен-экономика харнесса.
// White-room: своя реализация, без копирования кода DSH.
// Формулы порога компакции — известные проверенные формулы (разбор поведения DSH
// @deepseek-ai/dsh-compaction-basic resolveCompactSpec), не копия реализации.
//
// Ключевые правила (уроки из граблей 24.12.2026, см. handoff/STATE.md):
//  1. Реальный предел бэкенда (гейтвей 307200) должен быть ЗНАТ контекстного окна модели.
//  2. Компакция — ДО обрыва стрима, а не после.
//  3. Оценка токенов — эвристика с запасом; usage от провайдера авторитетнее.
//  4. Большие выводы инструментов режутся при записи в историю, а не при чтении.

const CYRILLIC_RE = /[\u0400-\u04FF\u0500-\u052F\u00A0-\u00FF]/;

/**
 * Эвристическая оценка числа токенов (Qwen-стиль токенизатора).
 * Кириллица ~1.8 символа/токен, латиница/цифры ~3.7, прочее (пунктуация, CJK, пробелы) ~3.
 * Умножается на estimatorSafetyFactor (по умолчанию 1.12) — лучше переоценить,
 * чем получить обрыв стрима на finish_reason=length.
 */
export function estimateTokens(text, estimatorSafetyFactor = 1.12) {
  if (!text) return 0;
  let ascii = 0, cyr = 0, other = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 128) ascii++;
    else if (CYRILLIC_RE.test(ch)) cyr++;
    else other++;
  }
  const raw = ascii / 3.7 + cyr / 1.8 + other / 3.0;
  return Math.ceil(raw * estimatorSafetyFactor);
}

/** Оценка текста сообщения вместе со служебными обёртками (role, tool-имена). */
export function estimateMessageTokens(messages, estimatorSafetyFactor = 1.12) {
  let total = 0;
  for (const m of messages) {
    total += 4; // обёртка сообщения
    if (typeof m.content === 'string') total += estimateTokens(m.content, estimatorSafetyFactor);
    if (m.tool_calls) {
      for (const tc of m.tool_calls) {
        total += estimateTokens((tc.function?.name || '') + (tc.function?.arguments || ''), estimatorSafetyFactor);
      }
    }
    if (m.name) total += estimateTokens(m.name, estimatorSafetyFactor);
  }
  return total;
}

/**
 * Бюджет запроса для конкретной модели.
 * Формулы порога компакции и retain — сверены с resolveCompactSpec DSH 0.3.0-rc.5
 * (стратегия «безопасно: ложный отказ лучше обрыва»):
 *   compactThreshold = floor(min(cw * safetyFactor, cw - mt - compactionMargin))
 *   hardLimit        = cw - compactionMargin  (после компакции must вписаться)
 */
export class Budget {
  constructor({ contextWindow, maxTokens, safetyFactor = 0.8, compactionMargin = 65536 }) {
    this.contextWindow = contextWindow;
    this.maxTokens = maxTokens;
    this.safetyFactor = safetyFactor;
    this.compactionMargin = compactionMargin;
    this.compactThreshold = Math.floor(Math.min(
      contextWindow * safetyFactor,
      contextWindow - maxTokens - compactionMargin,
    ));
    this.hardLimit = contextWindow - compactionMargin;
    if (this.compactThreshold <= 0 || this.hardLimit <= 0) {
      throw new Error(`Бюджет нереален: cw=${contextWindow}, mt=${maxTokens}`);
    }
  }

  /** Влезает ли промпт (оценка) плюс запас на генерацию? */
  fits(promptTokens) {
    return promptTokens + this.maxTokens <= this.hardLimit;
  }

  needsCompaction(promptTokens) {
    return promptTokens > this.compactThreshold;
  }

  /** Проценты занятого контекста — для статус-строки. */
  usagePercent(promptTokens) {
    return Math.round((promptTokens / this.contextWindow) * 1000) / 10;
  }
}

/**
 * Резка результата инструмента при записи в историю (правило «не вываливать большие
 * выводы в транскрипт»). Сохраняет начало и конец, ставит явный маркер.
 */
export function pruneToolResult(text, capChars = 6000) {
  if (typeof text !== 'string' || text.length <= capChars) return text;
  const head = Math.floor(capChars * 0.45);
  const tail = capChars - head;
  const pruned = text.length - capChars;
  return (
    text.slice(0, head) +
    `\n\n[... harness: вырезано ${pruned} символов (${text.length} всего; лимит ${capChars}). ` +
    `Перечитай файл точечно (offset/limit), если хвост важен ...]\n\n` +
    text.slice(-tail)
  );
}

/**
 * План компакции: какие сообщения суммировать, какие сохранить дословно.
 * Сохраняем последние keepRecentMessages (свап-окно диалога), всё остальное — в сводку.
 * system-сообщения и уже готовый memory-блок не трогаем (их подаёт system.js отдельно).
 */
export function planCompaction(history, keepRecentMessages = 12) {
  if (history.length <= keepRecentMessages) return null;
  const splitAt = history.length - keepRecentMessages;
  const toSummarize = history.slice(0, splitAt);
  const toKeep = history.slice(splitAt);
  // Не суммируем одиночный хвост без пары — смысла нет.
  if (toSummarize.length === 0) return null;
  return { toSummarize, toKeep };
}

/** Сводка использования за ход/сессию (видимость токенов — «быть лучше DSH по токенам»). */
export class UsageLedger {
  constructor() {
    this.calls = 0;
    this.promptTokens = 0;   // провайдерский usage, если отдал; иначе 0
    this.completionTokens = 0;
    this.estimatedPromptTokens = 0;
    this.compactions = 0;
    this.prunedChars = 0;
  }

  addCall({ usage, estimatedPrompt }) {
    this.calls++;
    if (usage) {
      this.promptTokens += usage.prompt_tokens || 0;
      this.completionTokens += usage.completion_tokens || 0;
    }
    this.estimatedPromptTokens += estimatedPrompt || 0;
  }

  addPruned(chars) { this.prunedChars += chars || 0; }

  report() {
    const lines = [];
    if (this.promptTokens || this.completionTokens) {
      lines.push(`провайдер: prompt=${this.promptTokens} completion=${this.completionTokens} (${this.calls} выз.)`);
    }
    lines.push(`оценка prompt: ~${this.estimatedPromptTokens}, компакций: ${this.compactions}, вырезано из тулзов: ${this.prunedChars} симв.`);
    return lines.join(' | ');
  }
}