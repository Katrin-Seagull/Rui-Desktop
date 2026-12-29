// audit.js — журнал аудита для корпоративного использования.
// Append-only JSONL: кто (сессия), когда, какой тулз, аргументы (срезка), решение гейта,
// размер результата, компакции, петли, остановы. Секреты маскируются перед записью.
// Файл НЕ содержит полных текстов сообщений — только метаданные и срезки (приватность + объём).

import fs from 'node:fs';
import path from 'node:path';
import { maskSecrets } from './safety.js';

export class AuditLog {
  /**
   * @param {string} dir — папка журнала (создаётся при необходимости)
   * @param {object} opts — {enabled, sessionId, date}
   */
  constructor(dir, { enabled = true, sessionId = 'none', date } = {}) {
    this.dir = dir;
    this.enabled = !!enabled;
    this.sessionId = sessionId;
    const d = date || new Date();
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
    this.file = path.join(dir, `audit-${stamp}.jsonl`);
    if (this.enabled) fs.mkdirSync(dir, { recursive: true });
  }

  /** Записать событие. Все строковые значения маскируются от секретов. */
  write(event) {
    if (!this.enabled) return;
    try {
      const line = JSON.stringify({ t: Date.now(), session: this.sessionId, ...event });
      fs.appendFileSync(this.file, maskSecrets(line) + '\n', 'utf8');
    } catch {
      // аудит не должен ронять харнесс — best-effort по дизайну
    }
  }

  /** Срезка аргументов тулза для журнала (коротко + без секретов). */
  static argsBrief(args) {
    try {
      const s = JSON.stringify(args ?? {});
      return maskSecrets(s.length > 200 ? s.slice(0, 200) + '…' : s);
    } catch {
      return '(нестрингофицируемо)';
    }
  }
}