// p33-lib.mjs — P3.3: общая библиотека «памяти проекта» (project_index + project_memory).
//
// Zero-deps: только node: built-ins. Хранилище — node:sqlite (DatabaseSync) если
// доступен (Node ≥22.5; на сервере v22.24 — experimental-предупреждение, но работает;
// на ПК v24.22 — стабилен), иначе честный fallback: чистый JS JSON-файл с атомарной
// записью (tmp+rename). Семантика v1 — лексический BM25 на чистом JS (решение лида:
// без тяжёлых ML-зависимостей; эмбеддинги/sqlite-vec — opt-in этап P3.3b).
//
// Приватность: индекс и память — локальные файлы (indexDir/storePath из конфига,
// по умолчанию вне индексируемого проекта — repos\Rui индексируется read-only).
// В stderr/журнал никогда не пишется содержимое чанков — только метрики и пути.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/**
 * Корень харнесса (scripts/tools/..).
 * P3.5b (SEA): в single-exe-сборке модули распакованы во временный каталог, а данные
 * (data/p33-index, data/p33-memory) должны жить в настоящем каталоге харнесса — его путь
 * ставит SEA-загрузчик в RUI_SEA_ROOT. В source-режиме переменная не задана — как прежде.
 */
export const HARNESS_ROOT = process.env.RUI_SEA_ROOT
  ? path.resolve(process.env.RUI_SEA_ROOT)
  : path.resolve(__dirname, '..', '..');

// ---------------------------------------------------------------- конфиг

const DEFAULT_TOOLS_CONFIG = {
  projectIndex: {
    indexDir: '', // пусто → <harness>/data/p33-index
    allowedRoots: [], // fail-closed: пусто = индексирование запрещено
    allowedExts: ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.md', '.json', '.txt', '.html', '.ini', '.toml', '.yaml', '.yml', '.ps1'],
    denyNames: ['config.json', 'oauth_config.json', 'keystore*', '*.jks', '*.key', '*.pem', '*.p12', 'server_dump*', '*.sqlite*', 'secrets*', '*token*', '*credential*', '.env*', 'id_rsa*', '*.bak*'],
    ignoreDirs: ['node_modules', '.git', 'dist', 'build', '__pycache__', '.venv', 'venv', 'target', '.next', '.cache', '.harness-index', 'backups', '_backups'],
    maxBytesPerFile: 1048576,
    maxFiles: 20000,
    maxChunkChars: 4000, // окно чанка: большие функции режутся на окна (BM25 не размывает огромные чанки)
    maxDepth: 30,
    minScore: 1.0,
    defaultTopK: 8,
  },
  projectMemory: {
    storePath: '', // пусто → <harness>/data/p33-memory/memory.sqlite3
    minScore: 0.5,
    defaultTopK: 5,
  },
  // P3.3b: семантический индекс (локальные ONNX-эмбеддинги). enabled=true по умолчанию,
  // но эмбеддинг происходит ТОЛЬКО если модель доступна в vendor/ — иначе честный warn и lexical.
  semantic: {
    enabled: true,
    model: 'multilingual-e5-small', // каталог vendor/models/<model>/ (model_quantized.onnx + tokenizer.json)
    vendorDir: '', // пусто → <harness>/vendor
    minScore: 0.12, // порог cosine уверенности для semantic-режима (ниже — честный «не нашёл»); калиброван под ЦЕНТРИРОВАННЫЕ косинусы (коррекция анизотропии e5, см. project_index.mjs semantic-канал)
    batchSize: 32, // максимум текстов на один ONNX-прогон
    maxSeqLen: 512, // обрезка последовательности токенов (max_position_embeddings e5-small)
    rrfK: 60, // константа Reciprocal Rank Fusion для hybrid
    candidatePool: 20, // сколько топ-чанков тянуть из semantic-канала в fusion
  },
};

/** Прочитать конфиг тулз-серверов (HARNESS_TOOLS_CONFIG или scripts/tools/tools.config.json). */
export function loadToolsConfig() {
  const envPath = process.env.HARNESS_TOOLS_CONFIG;
  const file = envPath && envPath.trim() ? path.resolve(envPath.trim()) : path.join(__dirname, 'tools.config.json');
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    // Битый/отсутствующий конфиг — не падение: дефолты, но allowedRoots пуст → fail-closed.
    raw = {};
  }
  const cfg = {
    projectIndex: { ...DEFAULT_TOOLS_CONFIG.projectIndex, ...(raw.projectIndex || {}) },
    projectMemory: { ...DEFAULT_TOOLS_CONFIG.projectMemory, ...(raw.projectMemory || {}) },
    semantic: { ...DEFAULT_TOOLS_CONFIG.semantic, ...(raw.semantic || {}) },
  };
  cfg._file = file;
  return cfg;
}

// ---------------------------------------------------------------- токенизация

const WORD_RE = /[\p{L}\p{N}]+/gu;

/** Разбить camelCase/PascalCase на части: handleError → handle,error; HTTPServer → http,server. */
export function splitCamel(word) {
  return String(word)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/\s+/)
    .filter(Boolean);
}

// Консервативный русский стеммер (эвристика v1, не libstemmer): снимаем распространённые
// окончания, если основа остаётся ≥4 символов. Применяется ЕДИНООБРАЗНО к индексу и
// запросу — этого достаточно для согласованного BM25. Ограничение честно задокументировано
// в отчёте (полная морфология — задача P3.3b с эмбеддингами).
const RU_ENDINGS = [
  'иями', 'ями', 'ами', 'иях', 'ях', 'ах', 'ов', 'ев', 'ок', 'ий', 'ой', 'ый', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие',
  'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ам', 'ям', 'а', 'я', 'о', 'е', 'у', 'ю', 'и', 'ы', 'ь', 'ъ',
].sort((a, b) => b.length - a.length);

export function ruStem(word) {
  const w = String(word);
  if (w.length <= 4 || !/[а-яё]/i.test(w)) return w;
  for (const e of RU_ENDINGS) {
    if (w.endsWith(e) && w.length - e.length >= 4) return w.slice(0, -e.length);
  }
  return w;
}

/**
 * Токенизировать текст: lowercase + Unicode-слова + camel/snake-разбивка.
 * Для каждого слова индексируются СЫРОЙ токен и СТЕМ (ruStem) — согласованно для
 * индекса и запроса: точные совпадения ловятся сырым, морфологические варианты — стемом.
 * Односимвольные токены отбрасываются (русские служебные «в/и/к/с…» — шум для BM25).
 * Ограничение v1 (честно): грубый стеммер не ловит все формы (ошибка/ошибок — чередование);
 * полная морфология — задача P3.3b (эмбеддинги).
 */
export function tokenize(text) {
  const out = [];
  const src = String(text || '');
  for (const m of src.matchAll(WORD_RE)) {
    for (const part of splitCamel(m[0])) {
      const lw = part.toLowerCase();
      if (lw.length < 2) continue;
      out.push(lw); // сырой токен
      const st = ruStem(lw);
      if (st !== lw) out.push(st); // стем (иначе дубль)
    }
  }
  return out;
}

// ---------------------------------------------------------------- BM25 (чистый JS, k1=1.5, b=0.75)

/** Статистика корпуса для bm25ScoreDoc. docs: [{tokens: string[]}]. */
export function bm25Stats(docs) {
  const df = new Map();
  let totalLen = 0;
  for (const d of docs) {
    totalLen += d.tokens.length;
    for (const t of new Set(d.tokens)) df.set(t, (df.get(t) || 0) + 1);
  }
  return {
    N: docs.length,
    avgdl: docs.length > 0 ? totalLen / docs.length : 1,
    df,
  };
}

/** BM25-оценка одного документа: tfMap — карта token→частота, docLen — длина в токенах. */
export function bm25ScoreDoc(tfMap, docLen, queryTokens, stats) {
  const { N, avgdl, df, k1 = 1.5, b = 0.75 } = stats;
  let s = 0;
  const seen = new Set();
  for (const t of queryTokens) {
    if (seen.has(t)) continue;
    seen.add(t);
    const f = tfMap.get(t) || 0;
    if (!f) continue;
    const n = df.get(t) || 0;
    const idVal = Math.log(1 + (N - n + 0.5) / (n + 0.5));
    s += idVal * (f * (k1 + 1)) / (f + k1 * (1 - b + b * (docLen / avgdl)));
  }
  return s;
}

/** Сниппет ≤maxChars вокруг первого совпадения любого из сырых слов запроса. */
export function makeSnippet(text, queryWords, maxChars = 300) {
  const src = String(text || '').replace(/\s+/g, ' ').trim();
  const lower = src.toLowerCase();
  let pos = -1;
  for (const w of queryWords || []) {
    const lw = String(w).toLowerCase();
    if (!lw) continue;
    const i = lower.indexOf(lw);
    if (i >= 0 && (pos < 0 || i < pos)) pos = i;
  }
  if (pos < 0) pos = 0;
  const start = Math.max(0, pos - 60);
  let snip = src.slice(start, start + maxChars);
  if (start + maxChars < src.length) snip += '…';
  return snip;
}

// ---------------------------------------------------------------- хранилище: node:sqlite или JSON

/** node:sqlite доступен? (true на Node ≥22.5; на 22 — experimental, но рабочий). */
export async function sqliteAvailable() {
  try {
    const mod = await import('node:sqlite');
    return !!(mod && mod.DatabaseSync);
  } catch {
    return false;
  }
}

function atomicWriteJson(file, obj) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  fs.renameSync(tmp, file);
}

/** sha256 содержимого чанка — ключ кэша эмбеддингов (P3.3b). */
export function chunkHash(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * Индекс-хранилище с единым интерфейсом для SQLite и JSON-fallback:
 *   getMeta(k)/setMeta(k,v) · listFiles() · replaceFile(path, chunks) · deleteFile(path)
 *   allChunks() · counts() · close()
 * chunk: {path, symbol, kind, start_line, end_line, text}
 */
export async function openIndexStore(file, opts = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (opts.backend !== 'json' && await sqliteAvailable()) {
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(file);
      db.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
               CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, mtime_ms INTEGER, size INTEGER);
               CREATE TABLE IF NOT EXISTS chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT, symbol TEXT, kind TEXT, start_line INTEGER, end_line INTEGER, text TEXT);
               CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path);`);
      // P3.3b: хеш содержимого чанка (миграция legacy-индексов P3.3) + таблица векторов.
      const cols = db.prepare(`PRAGMA table_info(chunks)`).all();
      if (!cols.some((c) => c.name === 'hash')) db.exec(`ALTER TABLE chunks ADD COLUMN hash TEXT`);
      db.exec(`CREATE TABLE IF NOT EXISTS vecs (hash TEXT PRIMARY KEY, model TEXT NOT NULL, dim INTEGER NOT NULL, vector BLOB NOT NULL);
               CREATE INDEX IF NOT EXISTS idx_vecs_model ON vecs(model);`);
      const qMeta = db.prepare('SELECT v FROM meta WHERE k=?');
      const sMeta = db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v');
      const qFiles = db.prepare('SELECT path, mtime_ms, size FROM files');
      const sFile = db.prepare('INSERT INTO files(path,mtime_ms,size) VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET mtime_ms=excluded.mtime_ms, size=excluded.size');
      const dFile = db.prepare('DELETE FROM files WHERE path=?');
      const dChunks = db.prepare('DELETE FROM chunks WHERE path=?');
      const sChunk = db.prepare('INSERT INTO chunks(path,symbol,kind,start_line,end_line,text,hash) VALUES(?,?,?,?,?,?,?)');
      const qChunks = db.prepare('SELECT path, symbol, kind, start_line, end_line, text, hash FROM chunks');
      const qCountFiles = db.prepare('SELECT COUNT(*) AS c FROM files');
      const qCountChunks = db.prepare('SELECT COUNT(*) AS c FROM chunks');
      return {
        backend: 'sqlite',
        getMeta: (k) => { const r = qMeta.get(k); return r ? r.v : null; },
        setMeta: (k, v) => sMeta.run(k, String(v)),
        listFiles: () => qFiles.all().map((r) => ({ path: r.path, mtime_ms: Number(r.mtime_ms), size: Number(r.size) })),
        replaceFile: (p, chunks, stat) => {
          dChunks.run(p);
          if (stat) sFile.run(p, stat.mtimeMs, stat.size); else dFile.run(p);
          for (const c of chunks) sChunk.run(p, c.symbol ?? null, c.kind, c.start_line, c.end_line, c.text, chunkHash(c.text));
        },
        deleteFile: (p) => { dFile.run(p); dChunks.run(p); },
        allChunks: () => qChunks.all().map((r) => ({ path: r.path, symbol: r.symbol, kind: r.kind, start_line: Number(r.start_line), end_line: Number(r.end_line), text: r.text, hash: r.hash || null })),
        // ---- P3.3b: векторы (кэш по sha256 содержимого чанка) ----
        setChunkHash: (id, hash) => { db.prepare('UPDATE chunks SET hash=? WHERE id=?').run(hash, id); },
        allChunkHashes: () => db.prepare('SELECT hash FROM chunks WHERE hash IS NOT NULL').all().map((r) => r.hash),
        getVecsByHashes: (hashes) => {
          const out = new Map();
          const q = db.prepare('SELECT hash, model, dim, vector FROM vecs WHERE hash=?');
          for (const h of hashes) {
            const r = q.get(h);
            if (r) out.set(h, { vector: r.vector, model: r.model, dim: Number(r.dim) });
          }
          return out;
        },
        setVec: (hash, model, dim, float32arr) => {
          db.prepare('INSERT OR REPLACE INTO vecs(hash,model,dim,vector) VALUES(?,?,?,?)')
            .run(hash, model, dim, Buffer.from(float32arr.buffer, float32arr.byteOffset, float32arr.byteLength));
        },
        vecCount: (model) => (model
          ? Number(db.prepare('SELECT COUNT(*) AS c FROM vecs WHERE model=?').get(model).c)
          : Number(db.prepare('SELECT COUNT(*) AS c FROM vecs').get().c)),
        gcVecs: (keepHashes) => {
          const keep = keepHashes instanceof Set ? keepHashes : new Set(keepHashes || []);
          const all = db.prepare('SELECT hash FROM vecs').all();
          const del = db.prepare('DELETE FROM vecs WHERE hash=?');
          let removed = 0;
          for (const r of all) {
            if (!keep.has(r.hash)) { del.run(r.hash); removed++; }
          }
          return removed;
        },
        counts: () => ({ files: Number(qCountFiles.get().c), chunks: Number(qCountChunks.get().c) }),
        close: () => { try { db.close(); } catch { /* уже закрыт */ } },
      };
    } catch {
      // node:sqlite сломался на конкретном файле — падаем в JSON-fallback (честно).
    }
  }
  // JSON-fallback: весь индекс в памяти, атомарная запись tmp+rename.
  let data = { meta: {}, files: {}, chunks: [], vecs: {} };
  try {
    if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { data = { meta: {}, files: {}, chunks: [], vecs: {} }; }
  if (!data.vecs || typeof data.vecs !== 'object') data.vecs = {}; // P3.3b: hash → {model, dim, vector(base64)}
  if (!Number.isInteger(data.nextId)) data.nextId = 1; // P3.3b: id чанков для setChunkHash
  let dirty = false;
  const save = () => { if (dirty) { atomicWriteJson(file, data); dirty = false; } };
  return {
    backend: 'json',
    getMeta: (k) => (k in data.meta ? data.meta[k] : null),
    setMeta: (k, v) => { data.meta[k] = String(v); dirty = true; },
    listFiles: () => Object.entries(data.files).map(([p, v]) => ({ path: p, mtime_ms: v.mtime_ms, size: v.size })),
    replaceFile: (p, chunks, stat) => {
      data.chunks = data.chunks.filter((c) => c.path !== p);
      if (stat) data.files[p] = { mtime_ms: stat.mtimeMs, size: stat.size }; else delete data.files[p];
      for (const c of chunks) data.chunks.push({ id: data.nextId++, path: p, symbol: c.symbol ?? null, kind: c.kind, start_line: c.start_line, end_line: c.end_line, text: c.text, hash: chunkHash(c.text) });
      dirty = true;
    },
    deleteFile: (p) => { data.chunks = data.chunks.filter((c) => c.path !== p); delete data.files[p]; dirty = true; },
    allChunks: () => data.chunks.map((c) => ({ ...c })),
    // ---- P3.3b: векторы (кэш по sha256 содержимого чанка) ----
    setChunkHash: (id, hash) => { const c = data.chunks.find((x) => x.id === id); if (c) { c.hash = hash; dirty = true; } },
    allChunkHashes: () => data.chunks.map((c) => c.hash).filter(Boolean),
    getVecsByHashes: (hashes) => {
      const out = new Map();
      for (const h of hashes) {
        const v = data.vecs[h];
        if (v) out.set(h, { vector: Buffer.from(v.vector, 'base64'), model: v.model, dim: Number(v.dim) });
      }
      return out;
    },
    setVec: (hash, model, dim, float32arr) => {
      data.vecs[hash] = { model, dim, vector: Buffer.from(float32arr.buffer, float32arr.byteOffset, float32arr.byteLength).toString('base64') };
      dirty = true;
    },
    vecCount: (model) => (model
      ? Object.values(data.vecs).filter((v) => v.model === model).length
      : Object.keys(data.vecs).length),
    gcVecs: (keepHashes) => {
      const keep = keepHashes instanceof Set ? keepHashes : new Set(keepHashes || []);
      let removed = 0;
      for (const h of Object.keys(data.vecs)) {
        if (!keep.has(h)) { delete data.vecs[h]; removed++; }
      }
      if (removed) dirty = true;
      return removed;
    },
    counts: () => ({ files: Object.keys(data.files).length, chunks: data.chunks.length }),
    close: () => save(),
  };
}

/**
 * Память-хранилище фактов (мини-граф: сущность/связь/факт) с единым интерфейсом
 * для SQLite и JSON-fallback (атомарная запись):
 *   add({entity,relation,fact,tags}) → {id, created_at} · all() · remove(id) · count() · close()
 */
export async function openMemoryStore(file, opts = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (opts.backend !== 'json' && await sqliteAvailable()) {
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(file);
      db.exec(`CREATE TABLE IF NOT EXISTS facts (id INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT, relation TEXT, fact TEXT, tags TEXT, created_at INTEGER);`);
      const sIns = db.prepare('INSERT INTO facts(entity,relation,fact,tags,created_at) VALUES(?,?,?,?,?)');
      const qAll = db.prepare('SELECT id, entity, relation, fact, tags, created_at FROM facts');
      const qOne = db.prepare('SELECT id, entity, relation, fact, tags, created_at FROM facts WHERE id=?');
      const dOne = db.prepare('DELETE FROM facts WHERE id=?');
      const qCount = db.prepare('SELECT COUNT(*) AS c FROM facts');
      const row = (r) => ({ id: Number(r.id), entity: r.entity, relation: r.relation, fact: r.fact, tags: r.tags ? JSON.parse(r.tags) : [], created_at: Number(r.created_at) });
      return {
        backend: 'sqlite',
        add: ({ entity, relation, fact, tags }) => {
          const now = Date.now();
          const res = sIns.run(entity, relation ?? null, fact, JSON.stringify(tags || []), now);
          return { id: Number(res.lastInsertRowid), created_at: now };
        },
        all: () => qAll.all().map(row),
        get: (id) => { const r = qOne.get(id); return r ? row(r) : null; },
        remove: (id) => dOne.run(id).changes > 0,
        count: () => Number(qCount.get().c),
        close: () => { try { db.close(); } catch { /* уже закрыт */ } },
      };
    } catch { /* JSON-fallback */ }
  }
  let data = { nextId: 1, facts: [] };
  try {
    if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { data = { nextId: 1, facts: [] }; }
  let dirty = false;
  const save = () => { if (dirty) { atomicWriteJson(file, data); dirty = false; } };
  return {
    backend: 'json',
    add: ({ entity, relation, fact, tags }) => {
      const id = data.nextId++;
      const created_at = Date.now();
      data.facts.push({ id, entity, relation: relation ?? null, fact, tags: tags || [], created_at });
      dirty = true;
      save();
      return { id, created_at };
    },
    all: () => data.facts.map((f) => ({ ...f })),
    get: (id) => { const f = data.facts.find((x) => x.id === id); return f ? { ...f } : null; },
    remove: (id) => {
      const i = data.facts.findIndex((x) => x.id === id);
      if (i < 0) return false;
      data.facts.splice(i, 1);
      dirty = true;
      save();
      return true;
    },
    count: () => data.facts.length,
    close: () => save(),
  };
}

// ---------------------------------------------------------------- структурные парсеры (regex-метод)

const PY_DECL = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;
const PY_CLASS = /^\s*class\s+([A-Za-z_]\w*)/;
const JS_DECL_RE = [
  [/^\s*(?:export\s+)?(?:default\s+)?async\s+function\s*\*?\s*([A-Za-z_$][\w$]*)/, 'function'],
  [/^\s*(?:export\s+)?(?:default\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, 'function'],
  [/^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/, 'class'],
  [/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>|class\b)/, 'variable'],
  [/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(/, 'variable'],
];
const JS_METHOD_RE = /^\s{2,}(?!if\b|for\b|while\b|switch\b|catch\b|return\b|class\b|function\b|new\b|else\b)(?:async\s+)?(?:get\s+|set\s+)?(?:\*?\s*)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/;
const MD_HEAD_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const KEYWORDS_NOT_METHOD = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'class', 'function', 'constructor', 'super', 'this']);

/**
 * Структурный разбор файла (метод=regex, честно помечено): символы по объявлениям.
 * Чанки длиннее maxChunkChars режутся на оконные подчанки (те же symbol/kind, точные
 * диапазоны строк) — иначе огромные функции размывают BM25-оценку нормализацией длины.
 * @returns {Array<{symbol:string|null, kind:string, start_line:number, end_line:number, text:string}>}
 */
export function parseFileStructure(relPath, ext, text, maxChunkChars = 4000) {
  const lines = String(text).split('\n');
  const n = lines.length;
  const cap = (s) => (s.length > maxChunkChars ? s.slice(0, maxChunkChars) : s);
  /** Чанк диапазона строк; при длине > maxChunkChars — окна по строкам (без разрыва строк). */
  const chunk = (symbol, kind, startLine, endLine) => {
    const full = lines.slice(startLine - 1, endLine).join('\n');
    if (full.length <= maxChunkChars) {
      return [{ symbol, kind, start_line: startLine, end_line: endLine, text: full }];
    }
    const out = [];
    let cur = [];
    let curLen = 0;
    let line = startLine;
    for (let l = startLine; l <= endLine; l++) {
      const lt = lines[l - 1];
      if (cur.length && curLen + lt.length + 1 > maxChunkChars) {
        out.push({ symbol, kind, start_line: line, end_line: l - 1, text: cur.join('\n') });
        cur = [];
        curLen = 0;
        line = l;
      }
      cur.push(lt);
      curLen += lt.length + 1;
    }
    if (cur.length) out.push({ symbol, kind, start_line: line, end_line: endLine, text: cur.join('\n') });
    return out;
  };

  if (ext === '.md') {
    const heads = [];
    for (let i = 0; i < n; i++) {
      const m = lines[i].match(MD_HEAD_RE);
      if (m) heads.push({ line: i + 1, level: m[1].length, title: m[2].trim() });
    }
    if (!heads.length) return chunk(null, 'file', 1, n);
    const out = [];
    for (let h = 0; h < heads.length; h++) {
      const cur = heads[h];
      let end = n;
      for (let j = h + 1; j < heads.length; j++) {
        if (heads[j].level <= cur.level) { end = heads[j].line - 1; break; }
      }
      out.push(...chunk(cur.title, 'heading', cur.line, Math.max(cur.line, end)));
    }
    return out;
  }

  if (ext === '.json') {
    let obj;
    try { obj = JSON.parse(text); } catch { return chunk(null, 'file', 1, n); }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return chunk(null, 'file', 1, n);
    const out = [];
    for (const [k, v] of Object.entries(obj)) {
      const vs = JSON.stringify(v);
      out.push({ symbol: k, kind: 'key', start_line: 1, end_line: n, text: cap(`${k}: ${vs ?? String(v)}`) });
    }
    return out.length ? out : chunk(null, 'file', 1, n);
  }

  if (ext === '.py') {
    const decls = [];
    for (let i = 0; i < n; i++) {
      const dm = lines[i].match(PY_DECL);
      const cm = lines[i].match(PY_CLASS);
      if (dm) decls.push({ line: i + 1, symbol: dm[1], kind: /^\s/.test(lines[i]) ? 'method' : 'function' });
      else if (cm) decls.push({ line: i + 1, symbol: cm[1], kind: 'class' });
    }
    if (!decls.length) return chunk(null, 'file', 1, n);
    const out = [];
    for (let d = 0; d < decls.length; d++) {
      const end = d + 1 < decls.length ? decls[d + 1].line - 1 : n;
      out.push(...chunk(decls[d].symbol, decls[d].kind, decls[d].line, Math.max(decls[d].line, end)));
    }
    return out;
  }

  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext)) {
    const decls = [];
    for (let i = 0; i < n; i++) {
      const line = lines[i];
      for (const [re, kind] of JS_DECL_RE) {
        const m = line.match(re);
        if (m) { decls.push({ line: i + 1, symbol: m[1], kind }); break; }
      }
      const mm = line.match(JS_METHOD_RE);
      if (mm && !KEYWORDS_NOT_METHOD.has(mm[1]) && !decls.some((d) => d.line === i + 1)) {
        decls.push({ line: i + 1, symbol: mm[1], kind: 'method' });
      }
    }
    if (!decls.length) return chunk(null, 'file', 1, n);
    const out = [];
    for (let d = 0; d < decls.length; d++) {
      const end = d + 1 < decls.length ? decls[d + 1].line - 1 : n;
      out.push(...chunk(decls[d].symbol, decls[d].kind, decls[d].line, Math.max(decls[d].line, end)));
    }
    return out;
  }

  // Прочие текстовые расширения: чанк всего файла (структурных символов нет — честно).
  return chunk(null, 'file', 1, n);
}

// ---------------------------------------------------------------- обход каталога

/** Базовое имя файла под deny-шаблон (glob-звёздочки, регистронезависимо). */
export function matchesDeny(basename, patterns) {
  const b = String(basename).toLowerCase();
  for (const p of patterns || []) {
    const re = new RegExp(`^${String(p).toLowerCase().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    if (re.test(b)) return true;
  }
  return false;
}

/** Разрешён ли root по allowlist (fail-closed; «~» = домашний каталог). */
export function isAllowedRoot(root, allowedRoots) {
  const resolved = path.resolve(root);
  const norm = (p) => {
    const r = path.resolve(String(p).replace(/^~(?=[/\\]|$)/, os.homedir()));
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const rn = norm(resolved);
  for (const a of allowedRoots || []) {
    const an = norm(a);
    if (rn === an || rn.startsWith(an.endsWith(path.sep) ? an : an + path.sep)) return true;
  }
  return false;
}

/** Имя файла индекса для root: basename + короткий хеш абсолютного пути. */
export function indexFileName(root) {
  const resolved = path.resolve(root);
  const h = crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 10);
  const base = (path.basename(resolved) || 'root').replace(/[^\w.-]+/g, '_').slice(0, 40);
  return `${base}-${h}.sqlite3`;
}
