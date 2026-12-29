// project_memory.mjs — P3.3: MCP stdio-сервер «графовая память проекта».
//
// Мини-граф фактов: (сущность, связь, факт) + теги + timestamp. Тулзы:
//   memory_add {entity, relation?, fact, tags?}   — добавить факт (возвращает id, created_at);
//   memory_search {query, topK?}                  — лексический BM25-поиск по фактам+сущностям+тегам;
//   memory_list {entity?, limit?}                 — список фактов (опционально по сущности);
//   memory_delete {id}                            — удалить факт по id.
//
// Хранилище: SQLite (node:sqlite DatabaseSync; на сервере Node 22.24 — experimental,
// но рабочий; на ПК Node 24 — стабилен) по пути projectMemory.storePath из конфига
// (по умолчанию <harness>/data/p33-memory/memory.sqlite3); если node:sqlite недоступен —
// честный fallback: чистый JS JSON-файл с атомарной записью (tmp+rename).
//
// Приватность: память — локальный файл на машине пользователя, не покидает её;
// в stderr/журнал пишется только id/метрики, содержимое фактов — нет.
//
// Запуск: node project_memory.mjs (stdio; конфиг — HARNESS_TOOLS_CONFIG или tools.config.json).

import fs from 'node:fs';
import path from 'node:path';
import { createMcpServer, serve, ToolError } from './mcp-stdio-server.mjs';
import { HARNESS_ROOT, loadToolsConfig, tokenize, bm25Stats, bm25ScoreDoc, makeSnippet, openMemoryStore } from './p33-lib.mjs';

const cfg = loadToolsConfig();
const PMC = cfg.projectMemory;

function storeFile() {
  return PMC.storePath && String(PMC.storePath).trim()
    ? path.resolve(String(PMC.storePath).trim())
    : path.join(HARNESS_ROOT, 'data', 'p33-memory', 'memory.sqlite3');
}

/** Текст факта для BM25: сущность + связь + факт + теги (без created_at). */
function factText(f) {
  return [f.entity, f.relation, f.fact, (f.tags || []).join(' ')].filter(Boolean).join('\n');
}

async function withStore(fn) {
  const store = await openMemoryStore(storeFile());
  try {
    return await fn(store);
  } finally {
    store.close();
  }
}

function clampTopK(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return PMC.defaultTopK || 5;
  return Math.min(50, Math.max(1, Math.round(n)));
}

const tools = [
  {
    name: 'memory_add',
    description: 'Записать факт в графовую память проекта: (сущность, связь?, факт, теги?). Факт переживает перезапуск (локальный файл). Возвращает id и created_at — сохраняйте id для memory_delete.',
    inputSchema: {
      type: 'object',
      properties: {
        entity: { type: 'string', description: 'Сущность (узел графа): файл, модуль, сервис, решение, человек… (≤200 симв.)' },
        relation: { type: 'string', description: 'Необязательно: тип связи к другой сущности (использует, зависит от, заменяет…)' },
        fact: { type: 'string', description: 'Сам факт (≤2000 симв.) — формулировка, полезная при поиске' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Необязательные теги для фильтрации/поиска' },
      },
      required: ['entity', 'fact'],
    },
    async handler(args) {
      const entity = String((args && args.entity) || '').trim();
      const fact = String((args && args.fact) || '').trim();
      if (!entity) throw new ToolError('нужна сущность (entity) — непустая строка', 'bad_args');
      if (!fact) throw new ToolError('нужен факт (fact) — непустая строка', 'bad_args');
      if (entity.length > 200) throw new ToolError('entity слишком длинный (≤200 символов)', 'bad_args');
      if (fact.length > 2000) throw new ToolError('fact слишком длинный (≤2000 символов)', 'bad_args');
      let relation = args && args.relation != null ? String(args.relation).trim() : null;
      if (relation === '') relation = null;
      if (relation && relation.length > 200) throw new ToolError('relation слишком длинный (≤200 символов)', 'bad_args');
      let tags = [];
      if (args && args.tags != null) {
        if (!Array.isArray(args.tags)) throw new ToolError('tags должен быть массивом строк', 'bad_args');
        tags = args.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20);
      }
      const res = await withStore((store) => ({ ...store.add({ entity, relation, fact, tags }), backend: store.backend }));
      return JSON.stringify({ ok: true, id: res.id, created_at: res.created_at, entity, relation, backend: res.backend });
    },
  },
  {
    name: 'memory_search',
    description: 'Лексический поиск (BM25) по графовой памяти проекта: факты, сущности, связи, теги. Top-k {id, entity, relation, fact, tags, score}. Ниже порога — честный ответ «не нашёл в памяти» + подсказка переформулировать (Corrective RAG v1: повтор делает агент).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поисковый запрос' },
        topK: { type: 'integer', description: 'Сколько результатов (1..50, по умолчанию defaultTopK конфига)' },
      },
      required: ['query'],
    },
    async handler(args) {
      const query = args && args.query;
      if (typeof query !== 'string' || !query.trim()) throw new ToolError('нужен непустой параметр query', 'bad_args');
      if (query.length > 500) throw new ToolError('query слишком длинный (≤500 символов)', 'bad_args');
      const topK = clampTopK(args && args.topK);
      const minScore = Number.isFinite(Number(PMC.minScore)) ? Number(PMC.minScore) : 0.5;
      const facts = await withStore((store) => store.all());
      const qTokens = tokenize(query);
      const rawWords = String(query).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2).map((w) => w.toLowerCase());
      const docs = facts.map((f) => ({ tokens: tokenize(factText(f)) }));
      const stats = bm25Stats(docs);
      const scored = [];
      for (let i = 0; i < facts.length; i++) {
        const s = bm25ScoreDoc(docs[i].tokens.reduce((m, t) => m.set(t, (m.get(t) || 0) + 1), new Map()), docs[i].tokens.length, qTokens, stats);
        if (s > 0) scored.push({ i, s });
      }
      scored.sort((a, b) => b.s - a.s);
      const above = scored.filter((x) => x.s >= minScore).slice(0, topK);
      if (!above.length) {
        return JSON.stringify({
          ok: true, found: false, query: query.trim(), min_score: minScore, total_facts: facts.length,
          message: `не нашёл в памяти проекта по запросу «${query.trim()}» (порог BM25 ${minScore})`,
          hint: 'Переформулируйте запрос или добавьте факт через memory_add. Один повтор с переформулировкой делает агент (Corrective RAG v1).',
        });
      }
      const results = above.map(({ i, s }) => {
        const f = facts[i];
        return {
          id: f.id, entity: f.entity, relation: f.relation, fact: f.fact, tags: f.tags || [],
          score: Math.round(s * 100) / 100, created_at: f.created_at,
          snippet: makeSnippet(factText(f), rawWords, 300),
        };
      });
      return JSON.stringify({ ok: true, found: true, query: query.trim(), min_score: minScore, top_k: topK, total_matches: scored.length, results });
    },
  },
  {
    name: 'memory_list',
    description: 'Список фактов графовой памяти проекта (id, entity, relation, fact, tags, created_at). Опциональный фильтр по сущности (точное совпадение entity).',
    inputSchema: {
      type: 'object',
      properties: {
        entity: { type: 'string', description: 'Необязательно: фильтр по сущности (точное совпадение)' },
        limit: { type: 'integer', description: 'Сколько записей вернуть (1..500, по умолчанию 50)' },
      },
    },
    async handler(args) {
      const entity = args && args.entity != null ? String(args.entity).trim() : null;
      const limit = Math.min(500, Math.max(1, Number(args && args.limit) || 50));
      const facts = await withStore((store) => store.all());
      let list = facts;
      if (entity) list = list.filter((f) => f.entity === entity);
      list = list.sort((a, b) => b.created_at - a.created_at).slice(0, limit);
      return JSON.stringify({ ok: true, total: facts.length, returned: list.length, entity_filter: entity || null, facts: list });
    },
  },
  {
    name: 'memory_delete',
    description: 'Удалить факт из графовой памяти по id (из memory_add/memory_list/memory_search). Если id не найден — честная ошибка.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'id факта (целое число)' },
      },
      required: ['id'],
    },
    async handler(args) {
      const id = Number(args && args.id);
      if (!Number.isInteger(id) || id <= 0) throw new ToolError('нужен целочисленный id факта', 'bad_args');
      const removed = await withStore((store) => store.remove(id));
      if (!removed) throw new ToolError(`факт с id=${id} не найден в памяти`, 'not_found');
      return JSON.stringify({ ok: true, deleted: true, id });
    },
  },
];

const srv = createMcpServer({ name: 'project-memory', version: '0.1.0', tools });
serve(srv);
