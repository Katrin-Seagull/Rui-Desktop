// meter.js — P3.4: метчик контекста/цены/времени (паттерн FreeHand).
//
// Компактный runtime-блок, который харнесс добавляет в промпт КАЖДЫМ запросом
// (отдельное system-сообщение в loop.buildRequestMessages). Блок перерисовывается
// на каждый ход, поэтому живёт в лупе, а не в статическом system.js (контракт
// system.js не трогаем — точечная правка).
//
// Что показывает (всё локально, из usage-данных харнесса; цены с P2-хаба НЕ тянем):
//  - размер контекста (contextWindow/maxTokens из конфига провайдера);
//  - оценка токенов текущего промпта (эвристика tokens.js);
//  - использованные токены сессии (UsageLedger: провайдерский usage либо оценка);
//  - цену — ТОЛЬКО если задана в конфиге (pricing.pricePer1kPrompt/pricePer1kCompletion);
//    не задана → честная строка «цена не задана», без выдуманных рублей;
//  - время сессии (мм:сс от создания лупа).
//
// Сверхкороткий runtime-промпт (паттерн FreeHand): блок — одна строка правил-фактов,
// без многостраничных пояснений. Тяжёлый статический префикс (system.js + systemSources)
// остаётся нетронутым — метчик лишь добавляет динамический хвост.

import { estimateTokens } from './tokens.js';

export class Meter {
  /**
   * @param {object} opts
   * @param {object} opts.providerCfg — {contextWindow, maxTokens} активного провайдера
   * @param {object} opts.cfg — полный config.json (секция pricing опциональна)
   * @param {object} opts.ledger — UsageLedger лупа (счётчик токенов сессии)
   * @param {number} [opts.startedAt] — метка старта сессии (мс); по умолчанию сейчас
   */
  constructor({ providerCfg = {}, cfg = {}, ledger = null, startedAt } = {}) {
    this.contextWindow = Number(providerCfg.contextWindow) || 0;
    this.maxTokens = Number(providerCfg.maxTokens) || 0;
    this.pricing = cfg && cfg.pricing ? cfg.pricing : null;
    this.ledger = ledger;
    this.startedAt = startedAt || Date.now();
  }

  /** Время сессии в секундах. */
  elapsedSeconds() {
    return Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
  }

  /** Время сессии в формате мм:сс. */
  elapsedMmSs() {
    const s = this.elapsedSeconds();
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  }

  /**
   * Строка цены. Честно: если цены не заданы в конфиге — рублей нет и быть не может.
   * Считаем по провайдерскому usage сессии (prompt/completion токены × цена за 1k).
   */
  priceLine() {
    const p = this.pricing;
    const hasPrompt = p && Number.isFinite(p.pricePer1kPrompt);
    const hasCompletion = p && Number.isFinite(p.pricePer1kCompletion);
    if (!hasPrompt && !hasCompletion) {
      return 'цена: не задана в конфиге (pricing.pricePer1kPrompt/pricePer1kCompletion) — честно без рублей';
    }
    const cur = (p && p.currency) || '₽';
    const usedP = this.ledger ? (this.ledger.promptTokens || 0) : 0;
    const usedC = this.ledger ? (this.ledger.completionTokens || 0) : 0;
    const cost = (usedP / 1000) * (hasPrompt ? p.pricePer1kPrompt : 0)
      + (usedC / 1000) * (hasCompletion ? p.pricePer1kCompletion : 0);
    return `цена: ~${cost.toFixed(4)} ${cur} (сессия: prompt ${usedP} + completion ${usedC} ток)`;
  }

  /**
   * Собрать блок метчика (одна строка).
   * @param {number} promptTokens — оценка токенов текущего промпта (без учёта самого блока)
   */
  render(promptTokens) {
    const parts = [];
    parts.push(`[meter] контекст ${this.contextWindow || '?'} ток${this.maxTokens ? ` (maxTokens ${this.maxTokens})` : ''}`);
    parts.push(`промпт сейчас ~${promptTokens || 0} ток`);
    const usedP = this.ledger ? (this.ledger.promptTokens || 0) : 0;
    const usedC = this.ledger ? (this.ledger.completionTokens || 0) : 0;
    const calls = this.ledger ? (this.ledger.calls || 0) : 0;
    const used = (usedP || usedC)
      ? `prompt ${usedP} + completion ${usedC}`
      : `оценка ~${this.ledger ? (this.ledger.estimatedPromptTokens || 0) : 0}`;
    parts.push(`сессия: ${used} ток (${calls} выз.)`);
    parts.push(this.priceLine());
    parts.push(`время ${this.elapsedMmSs()}`);
    return parts.join(' | ');
  }
}

/**
 * Собрать метчик из конфига/провайдера/леджера (удобная точка входа для лупа и CLI).
 * @returns {Meter|null} null, если метчик выключен конфигом (meter.enabled === false)
 */
export function buildMeter(cfg, providerCfg, ledger, startedAt) {
  if (cfg && cfg.meter && cfg.meter.enabled === false) return null;
  return new Meter({ providerCfg, cfg, ledger, startedAt });
}

/** Оценка токенов блока метчика (для бюджет-гейта: блок — часть промпта). */
export function meterTokens(meter, promptTokens) {
  if (!meter) return 0;
  return estimateTokens(meter.render(promptTokens));
}
