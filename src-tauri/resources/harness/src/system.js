// system.js — сборка системного промпта под бюджетом.
// Правило двух контуров (аудит Rui AI): статический префикс держим компактным и
// стабильным (для KV-кэша локальных моделей), тяжёлое подгружаем точечно тулзами.

import fs from 'node:fs';
import path from 'node:path';
import { readTextFileSmart } from './safety.js';
import { estimateTokens } from './tokens.js';

const BASE_INSTRUCTION = `Ты — агент харнесса «Наш харнес» (Rui ecosystem). Работаешь в рабочей папке проекта.

Правила:
1. Инструменты вызывай точно и экономно: читай файл точечно (offset/limit), ищи через search, а не перебором.
2. Результаты инструментов режет харнесс — если хвост обрезан, перечитай точечно.
3. Не вываливай большие вывод в ответ: фильтруй, показывай выжимку.
4. Перед правкой файла прочитай его актуальное состояние (не по памяти).
5. Отвечай по-русски, живо и по делу. Если команда разрушительная — харнесс её отклонит; не пытайся обойти.
6. Петли повторений недопустимы: если заметил, что повторяешься — остановись и скажи, что застрял.`;

/**
 * Собрать системный промпт: база + источники из config (AGENTS.md, STATE.md) с кэпом.
 * @param {object} cfg — полный config.json
 * @param {string} workspaceRoot
 * @returns {{text: string, tokens: number, sources: Array}}
 */
export function buildSystemPrompt(cfg, workspaceRoot) {
  const parts = [BASE_INSTRUCTION.trim()];
  const sources = [];

  parts.push(
    `\n\n## Окружение\n` +
    `- Рабочая папка: ${workspaceRoot.replace(/\\/g, '/')}\n` +
    `- Дата: ${new Date().toISOString().slice(0, 10)}\n` +
    `- ОС: ${process.platform} ${process.arch}, Node ${process.version}`,
  );
  // Подсказка node-пути: экономит модели ходы поиска (integration-аудит 25.12:
  // 13 ходов и ~201k токенов prompt ушло на поиск node, когда его нет в PATH).
  parts.push(`- Node (этот процесс харнесса; используй полный путь для запуска скриптов): ${process.execPath}`);

  for (const src of cfg.systemSources || []) {
    try {
      if (src.enabled === false) {
        sources.push({ label: src.label, path: src.path, included: false, reason: 'выключен конфигом' });
        continue;
      }
      const abs = src.path.startsWith('~')
        ? path.join(process.env.USERPROFILE || '', src.path.slice(1))
        : path.resolve(workspaceRoot, src.path);
      if (!fs.existsSync(abs)) {
        sources.push({ label: src.label, path: src.path, included: false, reason: 'нет файла' });
        continue;
      }
      let text = readTextFileSmart(abs);
      let truncated = false;
      if (src.maxChars && text.length > src.maxChars) {
        text = text.slice(0, src.maxChars) + `\n[... обрезано харнессом: ${text.length} → ${src.maxChars} симв. Полный файл читай тулзой read_file ...]`;
        truncated = true;
      }
      parts.push(`\n\n## Источник: ${src.label || src.path}\n${text}`);
      sources.push({ label: src.label, path: src.path, included: true, chars: text.length, truncated });
    } catch (e) {
      sources.push({ label: src.label, path: src.path, included: false, reason: e.message });
    }
  }

  const text = parts.join('\n');
  return { text, tokens: estimateTokens(text), sources };
}
