// project_index.mjs — P3.3/P3.3b: MCP stdio-сервер «структурный+лексический+семантический индекс проекта».
//
// Тулзы:
//   index_project {root, exts?} — скан каталога, структурный индекс символов
//     (метод=regex: функции/классы/методы/заголовки/ключи json; web-tree-sitter WASM —
//     opt-in позже, см. отчёт), хранение в SQLite (node:sqlite) или JSON-fallback,
//     инкрементальный ребилд по mtime+size, метрики (файлы/чанки/мс). P3.3b: если
//     semantic.enabled И модель доступна в vendor/ — эмбеддинг новых/изменённых чанков
//     (локальный ONNX e5-small, кэш по sha256 содержимого); иначе честный warn в stderr
//     и индекс остаётся lexical.
//   search_project {query, topK?, mode?} — режимы: lexical (BM25, как P3.3), semantic
//     (cosine по векторам), hybrid (Reciprocal Rank Fusion BM25+cosine; дефолт при
//     доступной модели). Ниже порогов — честный ответ «не нашёл в индексе» + подсказка
//     переформулировать (Corrective RAG v1: повтор с переформулировкой делает агент).
//   index_status {root?} — размер индекса, свежесть, файлы/чанки, метод парсера.
//     P3.3b: + semantic-статус (модель, dim, число векторов, мс последнего эмбеддинга).
//   reindex {root} — принудительный полный ребилд.
//
// Приватность и безопасность:
//   - индекс хранится ВНЕ индексируемого проекта (indexDir из конфига, по умолчанию
//     <harness>/data/p33-index/) — repos\Rui индексируется read-only, записей в него нет;
//   - root обязан войти в allowedRoots конфига (fail-closed, как convertDoc в P3.2);
//   - deny-список имён (config.json, oauth_config.json, keystore*, *.bak* и т.п.) —
//     секреты и бэкапы не индексируются;
//   - в stderr/журнал пишется только метрика и пути, НИКОГДА содержимое чанков;
//   - P3.3b: модель и векторы только на этой машине (vendor/ в gitignore); запросы и
//     чанки в журнал не пишутся.
//
// Запуск: node project_index.mjs (stdio; конфиг — HARNESS_TOOLS_CONFIG или tools.config.json).

import fs from 'node:fs';
import path from 'node:path';
import { createMcpServer, serve, ToolError } from './mcp-stdio-server.mjs';
import {
  HARNESS_ROOT, loadToolsConfig, tokenize, bm25Stats, bm25ScoreDoc, makeSnippet,
  openIndexStore, parseFileStructure, matchesDeny, isAllowedRoot, indexFileName, chunkHash,
} from './p33-lib.mjs';
import {
  semanticConfig, semanticModelPresent, getSemanticEngine, cosineTopK, rrfFuse,
  QUERY_PREFIX, PASSAGE_PREFIX, inSeaContext,
} from './semantic.mjs';

const cfg = loadToolsConfig();
const PIC = cfg.projectIndex;
const SEM = semanticConfig(cfg);

// Кэш чанков+BM25 в памяти процесса (сервер долгоживущий): root → {chunks, tfs, stats, counts, builtAt}.
// Инвалидируется index_project/reindex. Это оптимизация, не хранилище: источник истины — файл индекса.
const searchCache = new Map();
let lastRoot = null;

function indexDir() {
  return PIC.indexDir && String(PIC.indexDir).trim()
    ? path.resolve(String(PIC.indexDir).trim())
    : path.join(HARNESS_ROOT, 'data', 'p33-index');
}

function storeFileFor(root) {
  return path.join(indexDir(), indexFileName(root));
}

function validateRoot(root, { mustExist = true } = {}) {
  if (typeof root !== 'string' || !root.trim()) throw new ToolError('нужен параметр root — абсолютный путь к корню проекта', 'bad_args');
  const resolved = path.resolve(root.trim());
  if (mustExist) {
    let st;
    try { st = fs.statSync(resolved); } catch { throw new ToolError(`root не существует или недоступен: ${resolved}`, 'bad_root'); }
    if (!st.isDirectory()) throw new ToolError(`root не каталог: ${resolved}`, 'bad_root');
  }
  if (!isAllowedRoot(resolved, PIC.allowedRoots)) {
    throw new ToolError(`root вне allowedRoots конфига (fail-closed): ${resolved}. AllowedRoots задаются в tools.config.json → projectIndex.allowedRoots`, 'root_denied');
  }
  return resolved;
}

function resolveExts(exts) {
  const allowed = new Set((PIC.allowedExts || []).map((e) => String(e).toLowerCase()));
  if (exts === undefined || exts === null) return allowed;
  if (!Array.isArray(exts) || exts.length === 0) throw new ToolError('exts должен быть непустым массивом строк (или опущен)', 'bad_args');
  const out = new Set();
  for (const e of exts) {
    const s = String(e).toLowerCase();
    const withDot = s.startsWith('.') ? s : `.${s}`;
    if (!allowed.has(withDot)) throw new ToolError(`расширение «${e}» вне allowedExts конфига (fail-closed)`, 'ext_denied');
    out.add(withDot);
  }
  return out;
}

/** Бинарный sniff: NUL в первых 8 КБ — не текст, пропускаем. */
function looksBinary(text) {
  return text.slice(0, 8192).includes('\u0000');
}

/**
 * P3.3b: фаза эмбеддингов — только новые/изменённые чанки (кэш по sha256 содержимого).
 * Модель грузится лениво (первый вызов); при недоступной модели — честный warn в stderr,
 * индекс остаётся lexical. Возвращает метрики для вывода тулзы (без текстов чанков).
 */
async function embedPhase(store) {
  if (!SEM.enabled) return { enabled: false, embedded_new: 0 };
  const engine = getSemanticEngine(cfg);
  if (!engine.available) {
    process.stderr.write(`[project-index] semantic: модель недоступна — ${engine.reason}. Индекс остаётся lexical (BM25).\n`);
    return { enabled: true, available: false, embedded_new: 0, reason: engine.reason };
  }
  const t0 = Date.now();
  const chunks = store.allChunks();
  const hashOf = (c) => c.hash || chunkHash(c.text);
  // Миграция legacy-чанков P3.3 (без hash): досчитать и сохранить, если есть id.
  for (const c of chunks) {
    if (!c.hash) {
      const h = chunkHash(c.text);
      if (c.id != null) store.setChunkHash(c.id, h);
      c.hash = h;
    }
  }
  const hashes = [...new Set(chunks.map(hashOf))];
  const vecMap = store.getVecsByHashes(hashes);
  const missingHashes = hashes.filter((h) => {
    const v = vecMap.get(h);
    return !v || v.model !== engine.model || v.dim !== engine.dim;
  });
  const missingSet = new Set(missingHashes);
  const textByHash = new Map();
  for (const c of chunks) {
    const h = hashOf(c);
    if (missingSet.has(h) && !textByHash.has(h)) textByHash.set(h, c.text);
  }
  let embedded = 0;
  const batchSize = SEM.batchSize;
  for (let i = 0; i < missingHashes.length; i += batchSize) {
    const batchHashes = missingHashes.slice(i, i + batchSize);
    const vecs = await engine.embed(batchHashes.map((h) => textByHash.get(h)), { prefix: PASSAGE_PREFIX });
    batchHashes.forEach((h, j) => store.setVec(h, engine.model, engine.dim, vecs[j]));
    embedded += batchHashes.length;
  }
  const vecsGc = store.gcVecs(new Set(hashes)); // векторы удалённых чанков
  const embedMs = Date.now() - t0;
  store.setMeta('semantic_model', engine.model);
  store.setMeta('semantic_dim', String(engine.dim));
  store.setMeta('semantic_last_embed_ms', String(embedMs));
  store.setMeta('semantic_vectors', String(store.vecCount()));
  return {
    enabled: true,
    available: true,
    model: engine.model,
    dim: engine.dim,
    embedded_new: embedded,
    embed_ms: embedMs,
    vectors_total: store.vecCount(),
    vecs_gc: vecsGc,
    model_load_ms: engine.stats && engine.stats.modelLoadMs != null ? engine.stats.modelLoadMs : null,
  };
}

/**
 * Полный/инкрементальный обход root и обновление индекса.
 * @returns метрики {files_scanned, files_indexed, files_unchanged, files_removed, files_skipped, chunks_total, truncated}
 */
async function buildIndex(root, { exts, forced = false } = {}) {
  const t0 = Date.now();
  const allowedExts = resolveExts(exts);
  const storePath = storeFileFor(root);
  if (forced && fs.existsSync(storePath)) {
    fs.rmSync(storePath, { force: true });
    // SQLite может держать -wal/-shm рядом — чистим и их (best-effort).
    for (const suf of ['-wal', '-shm']) { try { fs.rmSync(storePath + suf, { force: true }); } catch { /* нет */ } }
  }
  const store = await openIndexStore(storePath);
  try {
    const prev = new Map(store.listFiles().map((f) => [f.path, f]));
    const seen = new Set();
    let scanned = 0, indexed = 0, unchanged = 0, skipped = 0, truncated = false;
    const idir = indexDir();

    const walk = (dir, depth) => {
      if (truncated || depth > (PIC.maxDepth || 30)) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (truncated) return;
        const full = path.join(dir, ent.name);
        if (ent.isSymbolicLink()) { skipped++; continue; } // симлинки не обходим (защита от петель)
        if (ent.isDirectory()) {
          if ((PIC.ignoreDirs || []).includes(ent.name)) continue;
          if (path.resolve(full) === idir) continue; // свой каталог индекса — не индексируем
          walk(full, depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!allowedExts.has(ext)) continue;
        if (matchesDeny(ent.name, PIC.denyNames)) { skipped++; continue; } // секреты/бэкапы — не индексируем
        scanned++;
        if (scanned > (PIC.maxFiles || 20000)) { truncated = true; continue; }
        let st;
        try { st = fs.statSync(full); } catch { skipped++; continue; }
        if (st.size > (PIC.maxBytesPerFile || 1048576)) { skipped++; continue; }
        const rel = path.relative(root, full).split(path.sep).join('/');
        seen.add(rel);
        const old = prev.get(rel);
        if (old && old.mtime_ms === Math.round(st.mtimeMs) && old.size === st.size) { unchanged++; continue; }
        let text;
        try { text = fs.readFileSync(full, 'utf8'); } catch { skipped++; continue; }
        if (looksBinary(text)) { skipped++; continue; }
        const chunks = parseFileStructure(rel, ext, text, PIC.maxChunkChars || 16000);
        store.replaceFile(rel, chunks, { mtimeMs: Math.round(st.mtimeMs), size: st.size });
        indexed++;
      }
    };
    walk(root, 0);

    // Удалённые файлы — из индекса.
    let removed = 0;
    for (const p of prev.keys()) {
      if (!seen.has(p)) { store.deleteFile(p); removed++; }
    }

    // P3.3b: эмбеддинг новых/изменённых чанков (если модель доступна; иначе warn и lexical).
    const semantic = await embedPhase(store);

    const counts = store.counts();
    store.setMeta('root', root);
    store.setMeta('built_at', String(Date.now()));
    store.setMeta('parser', 'regex');
    store.setMeta('backend', store.backend);
    store.setMeta('files', String(counts.files));
    store.setMeta('chunks', String(counts.chunks));

    searchCache.delete(root); // чанки изменились — кэш поиска сбрасывается
    lastRoot = root;
    return {
      files_scanned: scanned,
      files_indexed: indexed,
      files_unchanged: unchanged,
      files_removed: removed,
      files_skipped: skipped,
      chunks_total: counts.chunks,
      truncated,
      ms: Date.now() - t0,
      semantic,
    };
  } finally {
    store.close();
  }
}

/** Загрузить чанки root в кэш BM25 (или взять из кэша). */
async function loadSearchCache(root) {
  if (searchCache.has(root)) return searchCache.get(root);
  const storePath = storeFileFor(root);
  if (!fs.existsSync(storePath)) return null;
  const store = await openIndexStore(storePath);
  try {
    const chunks = store.allChunks();
    const counts = store.counts();
    const docs = chunks.map((c) => ({ tokens: tokenize(`${c.text}\n${c.path}`) }));
    for (let i = 0; i < chunks.length; i++) chunks[i].tokens_len = docs[i].tokens.length;
    // Токены символа — для boost при совпадении запроса с именем символа.
    for (const c of chunks) c.symTokens = c.symbol ? new Set(tokenize(c.symbol)) : null;
    const stats = bm25Stats(docs);
    const tfs = docs.map((d) => {
      const m = new Map();
      for (const t of d.tokens) m.set(t, (m.get(t) || 0) + 1);
      return m;
    });
    const cache = { chunks, tfs, stats, counts, builtAt: Number(store.getMeta('built_at') || 0), backend: store.backend };
    searchCache.set(root, cache);
    return cache;
  } finally {
    store.close();
  }
}

/**
 * Найти самый свежий индекс в indexDir (по meta.built_at). Нужно потому, что MCP-сервер
 * харнесс спавнит заново на каждую сессию: lastRoot/searchCache холодные, а индекс-файл
 * на диске есть. Без root-аргумента search_project/index_status берут этот индекс.
 */
async function findLatestIndexRoot() {
  const dir = indexDir();
  let dirEntries;
  try { dirEntries = fs.readdirSync(dir); } catch { return null; }
  let best = null;
  for (const f of dirEntries) {
    const file = path.join(dir, f);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      const store = await openIndexStore(file);
      try {
        const builtAt = Number(store.getMeta('built_at') || 0);
        const root = store.getMeta('root');
        if (root && (!best || builtAt > best.builtAt)) best = { root, builtAt };
      } finally {
        store.close();
      }
    } catch { /* битый файл индекса — пропускаем */ }
  }
  return best ? best.root : null;
}

// ---------------------------------------------------------------- тулзы

const tools = [
  {
    name: 'index_project',
    description: 'Построить/обновить структурный индекс проекта: скан каталога (игнор node_modules/.git/dist/build/*.bak*/бинарники/секретов), символы (функции/классы/методы/заголовки/ключи) методом regex, инкрементально по mtime+size. Индекс хранится локально ВНЕ проекта (read-only к индексируемому каталогу). P3.3b: при semantic.enabled и доступной модели — эмбеддинг новых/изменённых чанков (локальный ONNX e5-small, кэш по хешу содержимого); иначе честный warn и индекс остаётся lexical. Возвращает метрики: файлы, чанки, мс, semantic.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Абсолютный путь к корню проекта (обязан входить в allowedRoots конфига)' },
        exts: { type: 'array', items: { type: 'string' }, description: 'Необязательный фильтр расширений (подмножество allowedExts конфига), напр. [".py", ".md"]' },
      },
      required: ['root'],
    },
    async handler(args) {
      const root = validateRoot(args && args.root);
      const metrics = await buildIndex(root, { exts: args && args.exts });
      const storePath = storeFileFor(root);
      let sizeBytes = 0;
      try { sizeBytes = fs.statSync(storePath).size; } catch { /* нет */ }
      return JSON.stringify({
        ok: true, root, index_file: storePath, index_size_bytes: sizeBytes,
        parser: 'regex', ...metrics, built_at: Date.now(),
      });
    },
  },
  {
    name: 'search_project',
    description: 'Поиск по чанкам индекса проекта. Режимы (mode): lexical — BM25 (чистый JS, как P3.3); semantic — cosine по локальным ONNX-эмбеддингам e5-small (P3.3b); hybrid — Reciprocal Rank Fusion BM25+cosine (дефолт при доступной модели). top-k результатов {path, symbol, score, snippet≤300 симв.}. Ниже порогов уверенности (projectIndex.minScore для BM25, semantic.minScore для cosine) — честный ответ «не нашёл в индексе» с подсказкой переформулировать; повторный поиск с переформулировкой делает агент (Corrective RAG v1). Требует предварительно построенного индекса (index_project).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поисковый запрос (слова, имя символа или формулировка из кода/документации)' },
        topK: { type: 'integer', description: 'Сколько результатов вернуть (1..50, по умолчанию defaultTopK конфига)' },
        root: { type: 'string', description: 'Необязательно: корень проекта, если в процессе уже индексеировались несколько' },
        mode: { type: 'string', enum: ['lexical', 'semantic', 'hybrid'], description: 'Режим поиска (по умолчанию hybrid при доступной модели, иначе lexical)' },
      },
      required: ['query'],
    },
    async handler(args) {
      const query = args && args.query;
      if (typeof query !== 'string' || !query.trim()) throw new ToolError('нужен непустой параметр query', 'bad_args');
      if (query.length > 500) throw new ToolError('query слишком длинный (≤500 символов)', 'bad_args');
      let root = args && args.root ? validateRoot(args.root) : lastRoot;
      if (!root) {
        const cached = [...searchCache.keys()][0];
        if (cached) root = cached;
      }
      if (!root) root = await findLatestIndexRoot(); // холодный процесс: индекс-файл на диске
      if (!root) throw new ToolError('индекс ещё не построен — сначала вызовите index_project {root}', 'no_index');
      const cache = await loadSearchCache(root);
      if (!cache) throw new ToolError(`индекс для «${root}» не найден — вызовите index_project {root}`, 'no_index');
      if (!cache.chunks.length) {
        return JSON.stringify({ ok: true, found: false, root, message: `индекс «${root}» пуст — нечего искать`, hint: 'Проверьте index_project: возможно, все файлы отфильтрованы (расширения/deny-список).', index: cache.counts });
      }
      const topK = Math.min(50, Math.max(1, Number(args && args.topK) || PIC.defaultTopK || 8));
      const minScore = Number.isFinite(Number(PIC.minScore)) ? Number(PIC.minScore) : 1.0;
      const modeArg = args && args.mode;
      const mode = ['lexical', 'semantic', 'hybrid'].includes(modeArg) ? modeArg : ((SEM.enabled && semanticModelPresent(cfg)) ? 'hybrid' : 'lexical');
      const qTokens = tokenize(query);
      const rawWords = String(query).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2).map((w) => w.toLowerCase());
      // ---- lexical-канал: BM25 + boost имени символа (как P3.3) ----
      const scored = [];
      for (let i = 0; i < cache.chunks.length; i++) {
        let s = bm25ScoreDoc(cache.tfs[i], cache.chunks[i].tokens_len || 0, qTokens, cache.stats);
        // Boost имени символа: если запрос полностью покрыт токенами символа
        // («build_llm_payload» → символ build_llm_payload), ранжируем его выше —
        // иначе огромные чанки функций размывают BM25-оценку.
        if (s > 0 && cache.chunks[i].symTokens && qTokens.length) {
          let covered = 0;
          for (const t of new Set(qTokens)) if (cache.chunks[i].symTokens.has(t)) covered++;
          if (covered === new Set(qTokens).size) s *= 2.5;
        }
        if (s > 0) scored.push({ i, s });
      }
      scored.sort((a, b) => b.s - a.s);
      // Дедупликация окон: большие символы/файлы нарезаны на чанки-окна; оставляем
      // самое высокооценённое окно на (path, symbol), иначе одна огромная функция
      // могла бы занять все слоты top-k.
      const lexRanked = [];
      const seenLex = new Set();
      for (const x of scored) {
        const c = cache.chunks[x.i];
        const key = c.symbol ? `${c.path}\u0000${c.symbol}` : `${c.path}\u0000`;
        if (seenLex.has(key)) continue;
        seenLex.add(key);
        lexRanked.push({ i: x.i, s: x.s, key });
      }
      const lexFound = lexRanked.length > 0 && lexRanked[0].s >= minScore;

      // ---- semantic-канал: cosine по векторам e5-small (P3.3b) ----
      let semRanked = null;
      let semInfo = { available: false };
      if (mode !== 'lexical') {
        const engine = SEM.enabled ? getSemanticEngine(cfg) : null;
        if (!engine || !engine.available) {
          semInfo = { available: false, reason: engine ? engine.reason : 'semantic отключён в конфиге (semantic.enabled=false)' };
          if (mode === 'semantic') {
            return JSON.stringify({
              ok: true, found: false, root, query, mode, method: 'semantic-unavailable', results: [],
              message: `семантический режим недоступен: ${semInfo.reason}`,
              hint: 'Скачайте модель: node scripts/tools/fetch_semantic_model.mjs — или используйте mode=lexical.',
            });
          }
          // hybrid деградирует до lexical с честной пометкой method.
        } else {
          const t0 = Date.now();
          const store = await openIndexStore(storeFileFor(root));
          let vectors = [];
          try {
            const qvec = (await engine.embed([query], { prefix: QUERY_PREFIX }))[0];
            const hashes = cache.chunks.map((c) => c.hash || chunkHash(c.text));
            const vecMap = store.getVecsByHashes(hashes);
            for (let i = 0; i < cache.chunks.length; i++) {
              const v = vecMap.get(hashes[i]);
              if (v && v.model === engine.model && v.dim === engine.dim) {
                vectors.push({ id: i, vec: new Float32Array(v.vector.buffer, v.vector.byteOffset, v.vector.length / 4) });
              }
            }
            if (vectors.length) {
              // Коррекция анизотропии (эффект BERT/e5-семейства): сырые эмбеддинги делят большую
              // общую компоненту (косинусы любых текстов 0.7+), что сжимает различия. Центрирование
              // по среднему корпуса (первая компонента all-but-the-top) восстанавливает разделимость:
              // related 0.3-0.45 vs unrelated 0.02-0.08 (проверено diag3.mjs). Среднее считается по
              // векторам, загруженным для этого запроса, — всегда согласовано с текущим индексом
              // (инкрементальные обновления не устаревают). Примечание: порог semantic.minScore
              // калиброван под центрированные косинусы (дефолт 0.12, см. tools.config.json).
              const dim = engine.dim;
              const mean = new Float64Array(dim);
              for (const { vec } of vectors) for (let d = 0; d < dim; d++) mean[d] += vec[d];
              for (let d = 0; d < dim; d++) mean[d] /= vectors.length;
              const centerNorm = (v) => {
                const out = new Float32Array(dim);
                let n = 0;
                for (let d = 0; d < dim; d++) { const x = v[d] - mean[d]; out[d] = x; n += x * x; }
                n = Math.sqrt(n) || 1;
                for (let d = 0; d < dim; d++) out[d] /= n;
                return out;
              };
              const qvecC = centerNorm(qvec);
              const centeredVectors = vectors.map(({ id, vec }) => ({ id, vec: centerNorm(vec) }));
              const top = cosineTopK(qvecC, centeredVectors, Math.min(SEM.candidatePool * 3, vectors.length));
              const seenSem = new Set();
              const ranked = [];
              for (const t of top) {
                const c = cache.chunks[t.id];
                const key = c.symbol ? `${c.path}\u0000${c.symbol}` : `${c.path}\u0000`;
                if (seenSem.has(key)) continue;
                seenSem.add(key);
                ranked.push({ i: t.id, s: t.score, key });
                if (ranked.length >= SEM.candidatePool) break;
              }
              semRanked = ranked;
            }
          } finally {
            store.close();
          }
          semInfo = { available: true, model: engine.model, dim: engine.dim, vectors: vectors.length, cosine_ms: Date.now() - t0 };
          if (!semRanked) semInfo.note = 'в индексе нет векторов этой модели — выполните index_project';
          if (mode === 'semantic' && !semRanked) {
            return JSON.stringify({
              ok: true, found: false, root, query, mode, method: 'semantic-no-vectors', results: [],
              message: `семантический индекс пуст (нет векторов модели ${engine.model})`,
              hint: 'Выполните index_project {root} — чанки будут эмбеддиться при доступной модели.',
            });
          }
        }
      }
      const semFound = !!semRanked && semRanked.length > 0 && semRanked[0].s >= SEM.minScore;
      const found = mode === 'semantic' ? semFound : (mode === 'lexical' ? lexFound : (lexFound || semFound));
      const indexInfo = { files: cache.counts.files, chunks: cache.counts.chunks, built_at: cache.builtAt, parser: 'regex', backend: cache.backend };
      if (!found) {
        const bestLex = lexRanked.length ? lexRanked[0].s.toFixed(2) : '—';
        const bestSem = semRanked && semRanked.length ? semRanked[0].s.toFixed(3) : '—';
        return JSON.stringify({
          ok: true, found: false, root, query, query_tokens: qTokens, mode, method: mode,
          min_score: minScore, semantic_min_score: SEM.minScore, index: indexInfo,
          results: [],
          message: `не нашёл в индексе по запросу «${query.trim()}» (пороги: BM25 ${minScore}, cosine ${SEM.minScore}; лучшие: BM25 ${bestLex}, cosine ${bestSem})`,
          hint: 'Переформулируйте запрос: другие ключевые слова, точное имя символа/функции или формулировка из кода/документации. Один повтор с переформулировкой делает агент (Corrective RAG v1); если и он не помог — честно скажите пользователю, что в индексе этого нет.',
        });
      }
      // ---- результаты ----
      const mkResult = (i, score, extra) => {
        const c = cache.chunks[i];
        return {
          path: c.path,
          symbol: c.symbol,
          kind: c.kind,
          score: Math.round(score * 10000) / 10000,
          start_line: c.start_line,
          end_line: c.end_line,
          snippet: makeSnippet(c.text, rawWords, 300),
          ...extra,
        };
      };
      let results;
      if (mode === 'semantic' && semRanked) {
        // semantic-режим: только cosine-канал (порог semantic.minScore).
        results = semRanked
          .filter((r) => r.s >= SEM.minScore)
          .slice(0, topK)
          .map((r) => mkResult(r.i, r.s, { semantic_score: Math.round(r.s * 1000) / 1000 }));
      } else if (mode === 'lexical' || !semRanked) {
        results = lexRanked.filter((r) => r.s >= minScore).slice(0, topK).map((r) => mkResult(r.i, r.s));
      } else {
        // hybrid: Reciprocal Rank Fusion (k=60) — устойчив к несопоставимым шкалам BM25 и cosine.
        const lexList = lexRanked.slice(0, SEM.candidatePool);
        const fused = rrfFuse([lexList, semRanked], SEM.rrfK);
        const byKey = new Map();
        for (const r of lexList) byKey.set(r.key, { lex: r, sem: null });
        for (const r of semRanked) {
          const e = byKey.get(r.key);
          if (e) e.sem = r; else byKey.set(r.key, { lex: null, sem: r });
        }
        const fusedArr = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, topK);
        results = fusedArr
          .filter(([key]) => {
            // Честность: в выдаче только чанки, прошедшие свой порог (или оба канала).
            const e = byKey.get(key);
            return (e.lex && e.lex.s >= minScore) || (e.sem && e.sem.s >= SEM.minScore);
          })
          .map(([key, rrf]) => {
            const e = byKey.get(key);
            const pick = e.lex && e.lex.i != null ? e.lex : e.sem;
            return mkResult(pick.i, rrf, {
              lexical_score: e.lex ? Math.round(e.lex.s * 100) / 100 : null,
              semantic_score: e.sem ? Math.round(e.sem.s * 1000) / 1000 : null,
            });
          });
      }
      const method = mode === 'hybrid' && !semRanked ? 'lexical (semantic недоступен)' : mode;
      return JSON.stringify({ ok: true, found: true, root, query, query_tokens: qTokens, mode, method, min_score: minScore, top_k: topK, total_matches: scored.length, results, semantic: semInfo, index: indexInfo });
    },
  },
  {
    name: 'index_status',
    description: 'Статус индекса проекта: размер файла индекса, свежесть (когда построен), число файлов/чанков, метод парсера (regex), backend хранилища (sqlite|json), P3.3b: semantic-статус (модель, dim, число векторов, мс последнего эмбеддинга — модель не грузится). Без параметров — статус последнего проиндексированного проекта.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Необязательно: корень проекта (по умолчанию — последний проиндексированный)' },
      },
    },
    async handler(args) {
      let root = args && args.root ? validateRoot(args.root) : (lastRoot || [...searchCache.keys()][0] || null);
      if (!root) root = await findLatestIndexRoot(); // холодный процесс: индекс-файл на диске
      if (!root) return JSON.stringify({ ok: true, built: false, message: 'индекс ещё не строился — вызовите index_project {root}' });
      const storePath = storeFileFor(root);
      if (!fs.existsSync(storePath)) return JSON.stringify({ ok: true, built: false, root, message: `файл индекса не найден: ${storePath} — вызовите index_project` });
      const store = await openIndexStore(storePath);
      try {
        const counts = store.counts();
        const builtAt = Number(store.getMeta('built_at') || 0);
        let sizeBytes = 0;
        try { sizeBytes = fs.statSync(storePath).size; } catch { /* нет */ }
        // P3.3b: semantic-статус из метаданных индекса (модель НЕ грузится — status лёгкий).
        const semModel = store.getMeta('semantic_model');
        const semDim = store.getMeta('semantic_dim');
        const semEmbedMs = store.getMeta('semantic_last_embed_ms');
        const semVectors = store.getMeta('semantic_vectors');
        // P3.5b: честный semantic-статус — в SEA vendor/ не включён (unavailable-in-sea).
        const semModelPresent = semanticModelPresent(cfg);
        const semStatus = inSeaContext() && !semModelPresent
          ? 'unavailable-in-sea'
          : (semModelPresent ? 'available' : 'unavailable');
        return JSON.stringify({
          ok: true, built: true, root, index_file: storePath, index_size_bytes: sizeBytes,
          backend: store.backend, parser: store.getMeta('parser') || 'regex',
          built_at: builtAt, age_seconds: builtAt ? Math.round((Date.now() - builtAt) / 1000) : null,
          files: counts.files, chunks: counts.chunks, node: process.version,
          semantic: {
            enabled: SEM.enabled,
            status: semStatus,
            model: semModel || null,
            dim: semDim ? Number(semDim) : null,
            vectors: semVectors ? Number(semVectors) : 0,
            last_embed_ms: semEmbedMs ? Number(semEmbedMs) : null,
            model_present: semModelPresent,
          },
        });
      } finally {
        store.close();
      }
    },
  },
  {
    name: 'reindex',
    description: 'Принудительный полный ребилд индекса проекта (индекс-файл удаляется и строится заново). То же, что index_project, но без инкрементальности — когда есть подозрение, что индекс рассинхронизирован с файлами. P3.3b: при semantic.enabled и доступной модели векторы перестраиваются заново (иначе — честный warn, lexical).',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Абсолютный путь к корню проекта (обязан входить в allowedRoots конфига)' },
      },
      required: ['root'],
    },
    async handler(args) {
      const root = validateRoot(args && args.root);
      const metrics = await buildIndex(root, { forced: true });
      return JSON.stringify({ ok: true, forced: true, root, parser: 'regex', ...metrics, built_at: Date.now() });
    },
  },
];

const srv = createMcpServer({ name: 'project-index', version: '0.1.0', tools });
serve(srv);
