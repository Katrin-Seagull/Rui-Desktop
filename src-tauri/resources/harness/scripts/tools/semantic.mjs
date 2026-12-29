// semantic.mjs — P3.3b: локальные семантические эмбеддинги для индекса проекта (project_index).
//
// Архитектура (решение P3.3b, задокументировано в отчёте):
//  - модель: intfloat/multilingual-e5-small (MIT), ПРЕДСОБРАННЫЙ ONNX-экспорт Xenova
//    (model_quantized.onnx, int8, ~118 МБ) — без torch/компилятора на ПК Екатерины;
//  - runtime: onnxruntime-node 1.31.1 (prebuilt napi-бинарники win32-x64 И linux-x64 в пакете),
//    разворачивается вручную из npm-тарбеллов в harness/vendor/ (gitignore) — npm на ПК нет;
//  - токенизатор: ручной Metaspace+Unigram (semantic-tokenizer.mjs) — меньше зависимостей, чем
//    @huggingface/transformers (тянет sharp и пр.);
//  - хранилище: векторы BLOB float32 в том же SQLite-индексе P3.3 (таблица vecs, ключ — sha256
//    содержимого чанка); поиск — brute-force cosine в чистом JS (для ≤50k чанков приемлемо);
//  - слияние с BM25: hybrid = Reciprocal Rank Fusion (k=60) — устойчив к несопоставимым шкалам
//    BM25 (безразмерная, >0, длинный хвост) и cosine ([−1,1]); «не нашёл» — если НИ lexical-top,
//    ни semantic-top не прошли свои пороги (честный ответ + подсказка, Corrective RAG v1);
//  - ленивая загрузка: движок создаётся при первом semantic/hybrid-запросе или при index_project
//    с semantic.enabled; status/reindex-метаданные модель НЕ грузят;
//  - приватность: модель и векторы только на ПК; в журнал/stderr — метрики (число чанков, мс,
//    модель), НИКОГДА текст чанков и запросы целиком;
//  - тесты: HARNESS_SEMANTIC_MOCK=1 → детерминированный мок-эмбеддер (bag-of-tokens через
//    tokenize() p33-lib с русским стеммингом → разреженный L2-нормированный вектор dim=384),
//    реальная модель в тестах НЕ грузится.
//
// Префиксы e5: запросы — 'query: ', чанки — 'passage: ' (требование intfloat/multilingual-e5;
// ONNX-экспорт префиксы НЕ применяет сам — добавляем здесь).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { HARNESS_ROOT, tokenize } from './p33-lib.mjs';
import { createTokenizer } from './semantic-tokenizer.mjs';

const MOCK = process.env.HARNESS_SEMANTIC_MOCK === '1';
const DIM = 384; // hidden_size multilingual-e5-small (config.json)

/**
 * P3.5b (SEA): запущены ли мы внутри single-executable application.
 * В SEA vendor/ (onnxruntime-node + модель e5-small, ~420 МБ) в сборку НЕ включён —
 * лёгкий exe; semantic-режим честно недоступен (unavailable-in-sea), работают lexical
 * и hybrid-lexical. Проверка через node:sea.isSea() (в source-режиме — false).
 */
export function inSeaContext() {
  try {
    return createRequire(import.meta.url)('node:sea').isSea();
  } catch {
    return false;
  }
}

/** Секция конфига semantic (с дефолтами). */
export function semanticConfig(cfg) {
  const sem = (cfg && cfg.semantic) || {};
  return {
    enabled: sem.enabled !== false,
    model: sem.model || 'multilingual-e5-small',
    vendorDir: sem.vendorDir && String(sem.vendorDir).trim() ? String(sem.vendorDir).trim() : path.join(HARNESS_ROOT, 'vendor'),
    minScore: typeof sem.minScore === 'number' ? sem.minScore : 0.12,
    batchSize: typeof sem.batchSize === 'number' && sem.batchSize > 0 ? Math.min(sem.batchSize, 64) : 32,
    maxSeqLen: typeof sem.maxSeqLen === 'number' && sem.maxSeqLen > 0 ? sem.maxSeqLen : 512,
    rrfK: typeof sem.rrfK === 'number' && sem.rrfK > 0 ? sem.rrfK : 60,
    candidatePool: typeof sem.candidatePool === 'number' && sem.candidatePool > 0 ? sem.candidatePool : 20,
  };
}

/** Дешёвая проверка (без загрузки модели): файлы модели на месте? */
export function semanticModelPresent(cfg) {
  const sem = semanticConfig(cfg);
  const dir = path.join(sem.vendorDir, 'models', sem.model);
  return fs.existsSync(path.join(dir, 'model_quantized.onnx')) && fs.existsSync(path.join(dir, 'tokenizer.json'));
}

// ---------------------------------------------------------------- cosine / RRF (чистый JS, экспортируются для тестов)

/**
 * Brute-force cosine top-k: q и vectors — Float32Array одинаковой размерности (L2-нормированы).
 * @param {Float32Array} q запрос-вектор
 * @param {{id: any, vec: Float32Array}[]} vectors
 * @param {number} k
 * @returns {{id: any, score: number}[]} отсортировано по score desc
 */
export function cosineTopK(q, vectors, k) {
  const out = [];
  for (const { id, vec } of vectors) {
    let dot = 0;
    const n = Math.min(q.length, vec.length);
    for (let i = 0; i < n; i++) dot += q[i] * vec[i];
    out.push({ id, score: dot });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, k);
}

/**
 * Reciprocal Rank Fusion: lists — массивы отсортированных по убыванию {key, score}.
 * score(key) = Σ по спискам 1/(rrfK + rank). Устойчив к несопоставимым шкалам BM25 и cosine.
 * @param {{key: string, score: number}[][]} lists
 * @param {number} rrfK
 * @returns {Map<string, number>} key → rrf-оценка
 */
export function rrfFuse(lists, rrfK = 60) {
  const fused = new Map();
  for (const list of lists) {
    for (let rank = 0; rank < list.length; rank++) {
      const key = list[rank].key;
      fused.set(key, (fused.get(key) || 0) + 1 / (rrfK + rank + 1));
    }
  }
  return fused;
}

// ---------------------------------------------------------------- мок-эмбеддер (тесты, HARNESS_SEMANTIC_MOCK=1)

/**
 * Детерминированный мок: bag-of-tokens (tokenize() p33-lib — с русским стеммингом, поэтому
 * «персоны» и «персона» пересекаются стемом) → разреженный вектор dim=384, L2-нормированный.
 * Cosine ≈ взвешенное пересечение лексики — достаточно для тестов ранжирования/порога/инкрементальности.
 */
function mockVector(text) {
  const vec = new Float32Array(DIM);
  const toks = tokenize(String(text));
  for (const tok of toks) {
    const h = crypto.createHash('sha256').update(tok).digest();
    vec[h.readUInt32BE(0) % DIM] += 1;
  }
  let n = 0;
  for (let i = 0; i < DIM; i++) n += vec[i] * vec[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < DIM; i++) vec[i] /= n;
  return vec;
}

function createMockEngine() {
  const state = { calls: 0, textsEmbedded: 0 };
  return {
    available: true,
    reason: 'mock (HARNESS_SEMANTIC_MOCK=1)',
    model: 'mock-deterministic',
    dim: DIM,
    stats: state,
    async embed(texts, opts = {}) {
      state.calls++;
      state.textsEmbedded += texts.length;
      const prefix = opts.prefix || '';
      return texts.map((t) => mockVector(prefix + t));
    },
  };
}

// ---------------------------------------------------------------- реальный движок (ONNX)

function createRealEngine(cfg) {
  const sem = semanticConfig(cfg);
  // P3.5b (SEA): в single-exe-сборке vendor/ нет и встраиваться не будет (см. inSeaContext
  // и docs/Сборка-sidecar-SEA.md) — честный unavailable-in-sea вместо «модель не найдена».
  if (inSeaContext()) {
    return {
      available: false,
      reason: 'unavailable-in-sea: SEA-сборка не включает vendor/ (onnxruntime-node + модель e5-small ~420 МБ) — semantic-режим выключен, доступны lexical/hybrid-lexical',
      model: sem.model,
      dim: 0,
    };
  }
  const modelDir = path.join(sem.vendorDir, 'models', sem.model);
  const modelFile = path.join(modelDir, 'model_quantized.onnx');
  const tokFile = path.join(modelDir, 'tokenizer.json');
  if (!fs.existsSync(modelFile) || !fs.existsSync(tokFile)) {
    return {
      available: false,
      reason: `модель не найдена: ${modelDir} — скачай: node scripts/tools/fetch_semantic_model.mjs`,
      model: sem.model,
      dim: 0,
    };
  }
  let ort;
  let tokenizer;
  try {
    // Резолв vendor/node_modules без npm: createRequire от фиктивного файла внутри vendor.
    const require = createRequire(path.join(sem.vendorDir, 'node_modules', 'noop.js'));
    ort = require('onnxruntime-node');
    tokenizer = createTokenizer(tokFile);
  } catch (e) {
    return { available: false, reason: `ошибка загрузки runtime/токенизатора: ${e.message}`, model: sem.model, dim: 0 };
  }

  let session = null;
  let modelLoadMs = null;
  async function getSession() {
    if (!session) {
      const t0 = Date.now();
      session = await ort.InferenceSession.create(modelFile, { executionProviders: ['cpu'], graphOptimizationLevel: 'all' });
      modelLoadMs = Date.now() - t0;
    }
    return session;
  }

  return {
    available: true,
    reason: 'onnx (onnxruntime-node, CPU)',
    model: sem.model,
    dim: DIM,
    stats: { get modelLoadMs() { return modelLoadMs; } },
    /**
     * embed(texts, {prefix}) → Float32Array[][] (L2-нормированные, mean-pooling по attention_mask).
     * Пакетно, батч ≤ sem.batchSize; паддинг до максимальной длины батча.
     */
    async embed(texts, opts = {}) {
      const sess = await getSession();
      const prefix = opts.prefix || '';
      const out = [];
      const batchSize = sem.batchSize;
      for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize);
        const idLists = batch.map((t) => tokenizer.encode(t, { prefix, maxLen: sem.maxSeqLen }));
        const seqLen = Math.max(...idLists.map((l) => l.length));
        const inputIds = new BigInt64Array(batch.length * seqLen).fill(BigInt(tokenizer.padId));
        const mask = new BigInt64Array(batch.length * seqLen);
        const typeIds = new BigInt64Array(batch.length * seqLen);
        idLists.forEach((l, r) => {
          for (let c = 0; c < l.length; c++) {
            inputIds[r * seqLen + c] = BigInt(l[c]);
            mask[r * seqLen + c] = 1n;
          }
        });
        const feeds = {
          input_ids: new ort.Tensor('int64', inputIds, [batch.length, seqLen]),
          attention_mask: new ort.Tensor('int64', mask, [batch.length, seqLen]),
          token_type_ids: new ort.Tensor('int64', typeIds, [batch.length, seqLen]),
        };
        const res = await sess.run(feeds);
        const hidden = res.last_hidden_state.data; // Float32Array [B, S, DIM]
        for (let r = 0; r < batch.length; r++) {
          const len = idLists[r].length;
          const pooled = new Float32Array(DIM);
          for (let s = 0; s < len; s++) {
            const off = (r * seqLen + s) * DIM;
            for (let d = 0; d < DIM; d++) pooled[d] += hidden[off + d];
          }
          for (let d = 0; d < DIM; d++) pooled[d] /= len; // mean pooling
          let nrm = 0; // L2-нормировка (sentence-transformers Normalize)
          for (let d = 0; d < DIM; d++) nrm += pooled[d] * pooled[d];
          nrm = Math.sqrt(nrm) || 1;
          for (let d = 0; d < DIM; d++) pooled[d] /= nrm;
          out.push(pooled);
        }
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------- синглтон (ленивая загрузка)

let engineSingleton = null;

/** Ленивый синглтон движка: мок (HARNESS_SEMANTIC_MOCK=1) либо реальный ONNX. */
export function getSemanticEngine(cfg) {
  if (engineSingleton) return engineSingleton;
  engineSingleton = MOCK ? createMockEngine() : createRealEngine(cfg);
  return engineSingleton;
}

/** Сбросить синглтон (для тестов). */
export function resetSemanticEngine() {
  engineSingleton = null;
}

export const QUERY_PREFIX = 'query: ';
export const PASSAGE_PREFIX = 'passage: ';