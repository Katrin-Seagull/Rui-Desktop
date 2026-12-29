// session.js — хранение сессий: append-only JSONL (урок DSH: одна строка = одно событие).
// Архивы можно жать zstd (Node 24 умеет), но по умолчанию plaintext — удобнее отладка.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export class SessionStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  newId() {
    const d = new Date();
    const p = (n, w = 2) => String(n).padStart(w, '0');
    // миллисекунды+случайный суффикс: два процесса харнесса не столкнутся на одном id (enterprise-конкурентность)
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    const rnd = Math.random().toString(36).slice(2, 6);
    return `s-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${ms}-${rnd}`;
  }

  filePath(id, compressed = false) {
    return path.join(this.dir, `${id}${compressed ? '.jsonl.zstd' : '.jsonl'}`);
  }

  create(id) {
    const file = this.filePath(id);
    fs.writeFileSync(file, '', { flag: 'wx' });
    return file;
  }

  append(id, event, { compressed = false } = {}) {
    const file = this.filePath(id, compressed);
    const line = JSON.stringify({ t: Date.now(), ...event }) + '\n';
    if (compressed) {
      // Дозапись в zstd-поток невозможна — храним sidecar plaintext и жмём при закрытии.
      fs.appendFileSync(this.filePath(id), line, 'utf8');
    } else {
      fs.appendFileSync(file, line, 'utf8');
    }
  }

  /** Прочитать события сессии (plaintext или .zstd). */
  load(id) {
    const plain = this.filePath(id);
    const comp = this.filePath(id, true);
    let text;
    if (fs.existsSync(comp)) {
      text = zlib.zstdDecompressSync(fs.readFileSync(comp)).toString('utf8');
    } else if (fs.existsSync(plain)) {
      text = fs.readFileSync(plain, 'utf8');
    } else {
      return null;
    }
    const events = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line)); } catch { /* битая строка — пропускаем */ }
    }
    return events;
  }

  /** Список сессий: id, время, размер, число пользовательских сообщений. */
  list() {
    const out = [];
    for (const f of fs.readdirSync(this.dir)) {
      // новый формат id: s-YYYYMMDD-HHMMSSmmm-xxxx; старый: s-YYYYMMDD-HHMMSS
      const m = f.match(/^(s-\d{8}-\d{6,9}(?:-[a-z0-9]+)?)(\.jsonl)?(\.zstd)?$/);
      if (!m) continue;
      const full = path.join(this.dir, f);
      const st = fs.statSync(full);
      let userMsgs = 0;
      try {
        const events = this.load(m[1]) || [];
        userMsgs = events.filter(e => e.type === 'user').length;
      } catch { /* повреждённая сессия — показываем как есть */ }
      out.push({ id: m[1], modified: st.mtimeMs, bytes: st.size, userMsgs });
    }
    return out.sort((a, b) => b.modified - a.modified);
  }
}

/**
 * Восстановить историю сообщений (user/assistant/tool) из событий сессии.
 * memory-блоки компакций склеиваются в одно system-сообщение памяти.
 */
export function eventsToMessages(events) {
  const messages = [];
  let memory = null;
  for (const e of events) {
    if (e.type === 'user') messages.push({ role: 'user', content: e.text });
    else if (e.type === 'assistant') {
      const m = { role: 'assistant', content: e.text || '' };
      if (e.toolCalls?.length) m.tool_calls = e.toolCalls;
      messages.push(m);
    } else if (e.type === 'tool') {
      messages.push({ role: 'tool', tool_call_id: e.toolCallId, name: e.name, content: e.text });
    } else if (e.type === 'compaction') {
      memory = e.summary; // последний memory-блок заменяет предыдущие
    }
  }
  return { messages, memory };
}