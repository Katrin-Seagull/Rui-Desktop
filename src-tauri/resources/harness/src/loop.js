// loop.js — агентный цикл: запрос → тулзы → результаты → ответ, с бюджет-гейтом,
// активной компакцией и детектором петель (урок adfb661b: 219k символов thinking-петли).

import { estimateMessageTokens, estimateTokens, Budget, planCompaction, pruneToolResult, UsageLedger } from './tokens.js';
import { toolsAsSchema } from './tools.js';
import { maskSecrets, classifyMcpMutation, normalizeMode, PLAN_MODE_BLOCK_MESSAGE } from './safety.js';
import { AuditLog } from './audit.js';
import { buildMeter } from './meter.js';
import { argsBriefMasked } from './mcp.js';

/** Тулзы, меняющие состояние (write/edit/shell) — под Reviewing Gate. */
const MUTATING_TOOLS = new Set(['write_file', 'edit_file', 'run_pwsh']);

export class AgentLoop {
  /**
   * @param {object} deps — {provider, providerCfg, tools, store, sessionId, cfg, systemPrompt, memory, history, onEvent, audit, confirm, yesMode, sampling, mode}
   */
  constructor(deps) {
    this.provider = deps.provider;
    this.providerCfg = deps.providerCfg;
    this.tools = deps.tools;
    this.store = deps.store;
    this.sessionId = deps.sessionId;
    this.cfg = deps.cfg;
    this.systemPrompt = deps.systemPrompt;
    this.memory = deps.memory || null;      // текст сводки компакции
    this.history = deps.history || [];       // сообщения после memory
    this.onEvent = deps.onEvent || (() => {});
    this.audit = deps.audit || null;
    this.confirm = deps.confirm || null;     // async (name, argsBrief) => boolean
    this.yesMode = !!deps.yesMode;
    // A3(b): разрешённые sampling-параметры из хаба ({temperature, top_p, maxTokens}); null — локальный провайдер сам решает.
    this.sampling = deps.sampling || null;
    // Этап 4: режимы plan/build. 'plan' — жёсткая блокировка мутаций (без confirm);
    // 'build' — мутации через confirm/Reviewing Gate, как раньше. По умолчанию 'build'
    // (обратная совместимость: cli.js режим не передаёт).
    this.mode = normalizeMode(deps.mode);
    this.gateOn = !!(deps.cfg.safety && deps.cfg.safety.reviewingGate);
    this.budget = new Budget({
      contextWindow: deps.providerCfg.contextWindow,
      // A3(b): эффективный max_tokens — хаб (sampling.max_tokens) приоритетнее локального providerCfg.
      maxTokens: (this.sampling && this.sampling.maxTokens) || deps.providerCfg.maxTokens,
      safetyFactor: deps.cfg.budget.safetyFactor,
      compactionMargin: deps.cfg.budget.compactionMargin,
    });
    this.ledger = new UsageLedger();
    this.toolSchema = toolsAsSchema(this.tools);
    this.toolMap = new Map(this.tools.map(t => [t.name, t]));
    this.toolSchemaTokens = estimateTokens(JSON.stringify(this.toolSchema), this.cfg.budget.estimatorSafetyFactor);
    // P3.4: метчик (паттерн FreeHand) — компактный блок контекст/токены/цена/время в промпте.
    // Выключается конфигом (meter.enabled=false). Ledger передаём по ссылке — метчик видит
    // накопленную статистику сессии в реальном времени.
    this.meter = buildMeter(this.cfg, deps.providerCfg, this.ledger, deps.startedAt);
    // P3.4: мгновенная команда «стоп» — отмена текущего хода без вызова модели.
    this.stopRequested = false;
    this._abort = null; // AbortController активного запроса к провайдеру (если есть)
  }

  /**
   * P3.4: запросить остановку текущего хода (мгновенная команда «стоп»/«отмени»).
   * Вызывается из REPL ДО отправки в модель: ставит флаг (ход остановится на границе
   * шагов) и прерывает живой запрос к провайдеру через AbortSignal. Не вызывает LLM.
   * @returns {boolean} true, если была что останавливать (активный ход)
   */
  requestStop() {
    const wasActive = this.stopRequested || !!this._abort;
    this.stopRequested = true;
    if (this._abort) {
      try { this._abort.abort(); } catch { /* уже отменён */ }
    }
    return wasActive;
  }

  /**
   * Этап 4: сменить режим на ходу ('plan'|'build'; всё остальное — 'build').
   * Применяется к следующим шагам цикла (текущий запрос не прерывается).
   * @returns {string} эффективный режим
   */
  setMode(mode) {
    this.mode = normalizeMode(mode);
    return this.mode;
  }

  /** Базовые сообщения (без метчика): system + memory + история. */
  buildBaseMessages() {
    const msgs = [{ role: 'system', content: this.systemPrompt }];
    if (this.memory) {
      msgs.push({ role: 'system', content: `## Память сессии (сводка ранее удалённого контекста)\n${this.memory}` });
    }
    return msgs.concat(this.history);
  }

  /** Собрать массив messages для запроса (system + memory + метчик + история). */
  buildRequestMessages() {
    const msgs = this.buildBaseMessages();
    if (this.meter) {
      // P3.4: метчик — отдельное system-сообщение в конце системной части (перед историей).
      // Рендерим от оценки базового промпта (без учёта самого блока — блок ~одна строка).
      msgs.push({ role: 'system', content: this.meter.render(this.estimateBaseTokens()) });
    }
    return msgs;
  }

  /** Оценка токенов базового промпта (без метчика): system + memory + история + схемы тулзов. */
  estimateBaseTokens() {
    return estimateMessageTokens(this.buildBaseMessages(), this.cfg.budget.estimatorSafetyFactor)
      + this.toolSchemaTokens;
  }

  /** Оценка токенов текущего промпта (эвристика): база + блок метчика + схемы тулзов. */
  estimatePromptTokens() {
    const base = this.estimateBaseTokens();
    if (!this.meter) return base;
    return base + estimateTokens(this.meter.render(base), this.cfg.budget.estimatorSafetyFactor);
  }

  /** Активная компакция: суммируем старую историю через модель, режем историю. */
  async compact() {
    const plan = planCompaction(this.history, this.cfg.budget.keepRecentMessages);
    if (!plan) return { compacted: false, reason: 'история короткая, компактить нечего' };
    this.onEvent({ kind: 'compact_start', dropped: plan.toSummarize.length, keep: plan.toKeep.length });

    const summarizeInput = plan.toSummarize.map(m => {
      if (m.role === 'user') return `ПОЛЬЗОВАТЕЛЬ: ${m.content}`;
      if (m.role === 'assistant') {
        const tc = m.tool_calls?.map(t => `${t.function.name}(${String(t.function.arguments).slice(0, 120)})`).join('; ');
        return `АССИСТЕНТ: ${m.content || ''}${tc ? ` [вызовы: ${tc}]` : ''}`;
      }
      if (m.role === 'tool') return `РЕЗУЛЬТАТ ТУЛЗА ${m.name}: ${String(m.content).slice(0, 400)}`;
      return '';
    }).join('\n');

    const previous = this.memory ? `Предшествующая сводка (учти и обнови):\n${this.memory}\n\n` : '';
    const res = await this.provider.chat(
      [
        { role: 'system', content: 'Ты — компактор контекста. Сожми диалог в плотную сводку: решения, факты, открытые задачи, грабли. Без вводных слов, максимум пользы на токен. Числа, пути, имена файлов и статусы сохраняй точно.' },
        { role: 'user', content: previous + summarizeInput + '\n\nСводка:' },
      ],
      { maxTokens: 1500, tools: null, stream: false },
    );

    this.memory = (res.content || '').trim() || this.memory;
    this.history = plan.toKeep;
    this.ledger.compactions++; // счётчик для /stats и пост-ходовой строки (F1, контекст-аудит 25.12)
    this.store.append(this.sessionId, { type: 'compaction', summary: this.memory, droppedMessages: plan.toSummarize.length });
    this.ledger.addCall({ usage: res.usage, estimatedPrompt: this.estimatePromptTokens() });
    this.audit?.write({ type: 'compaction', droppedMessages: plan.toSummarize.length, keptMessages: plan.toKeep.length, summaryTokens: estimateTokens(this.memory) });
    this.onEvent({ kind: 'compact_done', summaryTokens: estimateTokens(this.memory) });
    return { compacted: true };
  }

  /**
   * Детектор петель: точные повторы фрагмента в хвосте ответа.
   * Наблюдённый класс инцидента (adfb661b) — дословное повторение одной фразы десятки раз.
   * Ложные срабатывания на «так,/окей» в живом русском сознательно НЕ ловим на MVP.
   */
  detectLoop(text) {
    const cap = this.cfg.budget.maxAssistantCharsForLoopCheck;
    if (!text || text.length < 1500) return null;
    const tail = text.slice(-cap);
    const chunk = tail.slice(-50);
    if (chunk.trim().length < 20) return null;
    let count = 0;
    let idx = 0;
    while ((idx = tail.indexOf(chunk, idx)) >= 0) {
      count++;
      idx += 50;
    }
    if (count >= 4) return { phrase: chunk.trim(), count };
    return null;
  }

  /**
   * Один пользовательский ход до финального ответа (или отключения).
   * @returns {{text: string, stopReason: string, stats: string}}
   */
  async run(userText) {
    // P3.4: сброс флага остановки в начале хода — «стоп», набранный в простое, не должен
    // останавливать следующий (уже осмысленный) запрос. During-run отмена ставит флаг заново.
    this.stopRequested = false;
    this.history.push({ role: 'user', content: userText });
    this.store.append(this.sessionId, { type: 'user', text: userText });

    const maxSteps = this.cfg.budget.maxStepsPerTurn;
    for (let step = 0; step < maxSteps; step++) {
      // P3.4: мгновенная команда «стоп» — останов хода на границе шагов (без нового
      // вызова модели). Флаг ставит REPL через requestStop() ДО отправки в модель.
      if (this.stopRequested) {
        this.audit?.write({ type: 'turn_stop', step, via: 'step_boundary' });
        this.onEvent({ kind: 'stopped', step });
        return { text: '', stopReason: 'stopped', stats: this.ledger.report() };
      }
      // 1. Бюджет-гейт: компакция ДО обрыва стрима (главный урок патча).
      let promptTokens = this.estimatePromptTokens();
      if (this.budget.needsCompaction(promptTokens)) {
        const r = await this.compact();
        if (r.compacted) promptTokens = this.estimatePromptTokens();
      }
      if (!this.budget.fits(promptTokens)) {
        const msg = `Контекст не влезает даже после компакции: оценка ${promptTokens} + maxTokens ${this.budget.maxTokens} > hardLimit ${this.budget.hardLimit}. Начни новую сессию — суть перенесена в STATE.md/память.`;
        this.onEvent({ kind: 'error', message: msg });
        return { text: '', stopReason: 'context_overflow', stats: this.ledger.report() };
      }
      this.onEvent({ kind: 'budget', promptTokens, percent: this.budget.usagePercent(promptTokens), threshold: this.budget.compactThreshold });

      // 2. Запрос к модели (стрим; onDelta показывает текст по мере генерации).
      let streamed = '';
      this._abort = new AbortController(); // P3.4: «стоп» может прервать живой запрос
      let res;
      try {
        res = await this.provider.chat(this.buildRequestMessages(), {
          tools: this.toolSchema,
          // A3(b): sampling из хаба до аргументов вызова модели; нет sampling — локальное поведение как было.
          maxTokens: (this.sampling && this.sampling.maxTokens) || this.providerCfg.maxTokens,
          temperature: this.sampling ? this.sampling.temperature : undefined,
          top_p: this.sampling ? this.sampling.top_p : undefined,
          signal: this._abort.signal, // P3.4: отмена «стоп» (провайдер не ретраит отменённый запрос)
          // stream не форсируем: решение за provider.defaultStream (--no-stream в CLI уважается)
          onDelta: (d) => { streamed += d; this.onEvent({ kind: 'delta', text: d }); },
          // Этап 4: reasoning — отдельное событие (провайдер отдаёт delta.reasoning /
          // delta.reasoning_content; см. provider.js). Delta-стрим не затрагивается.
          onReasoning: (t) => { this.onEvent({ kind: 'reasoning', text: t }); },
        });
      } catch (e) {
        this._abort = null;
        // P3.4: ход прерван командой «стоп» — честный останов, а не ошибка провайдера.
        if (this.stopRequested) {
          if (streamed) {
            this.history.push({ role: 'assistant', content: streamed });
            this.store.append(this.sessionId, { type: 'assistant', text: streamed, stopped: true });
          }
          this.audit?.write({ type: 'turn_stop', step, via: 'abort' });
          this.onEvent({ kind: 'stopped', step });
          return { text: streamed, stopReason: 'stopped', stats: this.ledger.report() };
        }
        throw e;
      }
      this._abort = null;
      this.ledger.addCall({ usage: res.usage, estimatedPrompt: promptTokens });

      // 3. Детектор петель.
      const full = res.content || streamed;
      const loop = this.detectLoop(full);
      if (loop) {
        const msg = `Харнесс прервал ход: похоже на петлю повторений («${loop.phrase.slice(0, 40)}…» ×${loop.count}). Не жди «продолжения» — переформулируй запрос или начни новую сессию.`;
        this.audit?.write({ type: 'loop_detected', phrase: loop.phrase.slice(0, 80), count: loop.count });
        this.onEvent({ kind: 'loop_detected', ...loop, message: msg });
        this.history.push({ role: 'assistant', content: full });
        this.store.append(this.sessionId, { type: 'assistant', text: full, loopDetected: true });
        return { text: '', stopReason: 'loop_detected', stats: this.ledger.report() };
      }

      // 4. Вызовы тулзов?
      const toolCalls = res.toolCalls;
      if (toolCalls?.length) {
        this.history.push({ role: 'assistant', content: full || '', tool_calls: toolCalls });
        this.store.append(this.sessionId, { type: 'assistant', text: full || '', toolCalls });
        for (const tc of toolCalls) {
          const result = await this.executeTool(tc);
          this.history.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: result.text });
          this.store.append(this.sessionId, { type: 'tool', toolCallId: tc.id, name: tc.function.name, text: result.text });
        }
        continue; // следующий шаг цикла
      }

      // 5. Финальный ответ.
      this.history.push({ role: 'assistant', content: full });
      this.store.append(this.sessionId, { type: 'assistant', text: full });
      return {
        text: full,
        stopReason: res.finishReason === 'length' ? 'max_tokens_reached' : 'done',
        stats: this.ledger.report(),
      };
    }
    return { text: '', stopReason: 'max_steps', stats: this.ledger.report() };
  }

  async executeTool(tc) {
    const name = tc.function.name;
    const tool = this.toolMap.get(name);
    let args = {};
    try {
      args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
    } catch (e) {
      return { text: `ОШИБКА АРГУМЕНТОВ: невалидный JSON (${e.message}). Исправь вызов.` };
    }
    if (!tool) {
      return { text: `НЕТ ТАКОГО ТУЛЗА: ${name}. Доступны: ${[...this.toolMap.keys()].join(', ')}.` };
    }

    // Reviewing Gate (встроенные) + safety-gate (MCP, P3.4): меняющие состояние тулзы —
    // только с подтверждением (или --yes). Мутации MCP классифицируются по явному списку
    // конфига (mcpServers[].mutatingTools[], source=config) либо эвристикой имени
    // (write/delete/remove/send/pay/exec/install, source=heuristic — честно помечается
    // в журнале). Подтверждение: REPL — интерактивный y/n; one-shot (нет confirm-колбэка)
    // — честный отказ, а не тихое выполнение.
    let gateDecision = 'n/a';
    let gateSource = null;
    const isMcpTool = !!(tool.mcp && tool.mcp.server && tool.mcp.tool);
    let mutating = MUTATING_TOOLS.has(name);
    if (isMcpTool) {
      const cls = classifyMcpMutation(tool.mcp.server, tool.mcp.tool, this.cfg);
      mutating = cls.mutating;
      gateSource = cls.source;
    }
    // Этап 4: Plan-режим — жёсткая блокировка ЛЮБЫХ мутаций БЕЗ запроса confirm.
    // Срабатывает независимо от Reviewing Gate/yesMode: read-only тулзы не затронуты.
    if (this.mode === 'plan' && mutating) {
      this.audit?.write({ type: 'plan_block', tool: name, args: AuditLog.argsBrief(args), mutating: true });
      this.onEvent({ kind: 'tool_error', name, id: tc.id, message: PLAN_MODE_BLOCK_MESSAGE });
      return { text: PLAN_MODE_BLOCK_MESSAGE };
    }
    if (mutating && this.gateOn) {
      // Срезка для подтверждения и журнала: для MCP — полная маскировка секретных полей
      // (argsBriefMasked); для встроенных — AuditLog.argsBrief (контракт и тесты не меняем).
      const brief = isMcpTool ? argsBriefMasked(args) : AuditLog.argsBrief(args);
      if (this.yesMode) {
        gateDecision = 'yes(--yes)';
      } else if (this.confirm) {
        let ok = false;
        try { ok = !!(await this.confirm(name, brief)); } catch { ok = false; } // ошибка confirm — fail-closed
        gateDecision = ok ? 'yes(confirm)' : 'no(confirm)';
      } else {
        gateDecision = 'no(no-confirm-callback)';
      }
      // Журнал: встроенные → type=gate (контракт не меняем); MCP → type=safety_gate + source.
      this.audit?.write(isMcpTool
        ? { type: 'safety_gate', tool: name, server: tool.mcp.server, source: gateSource, args: brief, decision: gateDecision }
        : { type: 'gate', tool: name, args: brief, decision: gateDecision });
      this.onEvent({ kind: 'gate', name, args: brief, decision: gateDecision });
      if (gateDecision.startsWith('no')) {
        const why = gateDecision === 'no(no-confirm-callback)'
          ? (isMcpTool ? 'подтверждение невозможно в one-shot (нет tty / нет --yes)' : 'подтверждение недоступно (одноразовый режим без --yes)')
          : 'пользователь отказал';
        const gateName = isMcpTool ? 'safety-gate' : 'Reviewing Gate';
        const srcNote = isMcpTool ? ` Источник мутации: ${gateSource}.` : '';
        return { text: `ОТКЛОНЕНО ${gateName}: ${name} не выполнен (${why}).${srcNote} В REPL подтверди y; в one-shot запусти с --yes. Аргументы: ${brief}` };
      }
    }

    this.onEvent({ kind: 'tool_start', name, id: tc.id, args });
    try {
      const raw = await tool.execute(args);
      const cap = this.cfg.budget.toolResultCapChars;
      const pruned = pruneToolResult(raw, cap);
      if (pruned.length < (raw || '').length) this.ledger.addPruned((raw || '').length - pruned.length);
      this.audit?.write({ type: 'tool_call', tool: name, args: AuditLog.argsBrief(args), mutating, gate: gateDecision, resultChars: (raw || '').length, pruned: pruned.length !== (raw || '').length });
      this.onEvent({ kind: 'tool_done', name, id: tc.id, chars: (raw || '').length, pruned: pruned.length !== (raw || '').length });
      return { text: pruned };
    } catch (e) {
      const msg = maskSecrets(`ОШИБКА ТУЛЗА ${name}: ${e.message}`);
      this.audit?.write({ type: 'tool_error', tool: name, args: AuditLog.argsBrief(args), gate: gateDecision, message: msg.slice(0, 300) });
      this.onEvent({ kind: 'tool_error', name, id: tc.id, message: msg });
      return { text: msg };
    }
  }
}
