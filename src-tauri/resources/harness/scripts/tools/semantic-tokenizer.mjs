// semantic-tokenizer.mjs — P3.3b: ручной Metaspace+Unigram токенизатор для multilingual-e5-small.
//
// Зачем ручной: на ПК Екатерины нет npm, а @huggingface/transformers тянет тяжёлые опциональные
// зависимости (sharp и пр.). tokenizer.json модели XLM-R-семейства (intfloat/multilingual-e5-small,
// MIT) — это sentencepiece Unigram: Metaspace-претокенизация (пробелы → ▁ U+2581) + Viterbi-
// сегментация по словарю из ~250k piece'ов с log-оценками. Это реализуемо на чистом JS (~200 строк)
// без единой зависимости. Честные ограничения (задокументировано в отчёте P3.3b):
//  - нормализация — приближение Precompiled charsmap (NFKC + снятие управляющих символов +
//    Replace " {2,}"→" "), а не побитовая копия бинарного charsmap HF;
//  - Viterbi без капа кандидатов на позицию (в sentencepiece/Rust-реализации есть свои детали
//    раннего отсечения) — для согласованных эмбеддингов это не критично: токенизация детерминирована
//    и едина для индекса и запроса;
//  - качество проверено end-to-end живым прогоном (щелевой кейс «где промпт персоны» → persona.txt),
//    а не побитовым сверением с HF fast-tokenizer.
//
// Формат tokenizer.json (HF tokenizers): model.type === 'Unigram', model.vocab = {id: [piece, score]}.
// Special-токены: <s>=0 (BOS), <pad>=1, </s>=2 (EOS), <unk>=3, <mask>=250001.

import fs from 'node:fs';

const BOS = '<s>';
const EOS = '</s>';
const PAD = '<pad>';
const UNK = '<unk>';
const MASK = '<mask>';
const SPECIALS = new Set([BOS, EOS, PAD, UNK, MASK]);
/** Штраф за символ, не покрытый ни одним piece'ом словаря (→ <unk>). Заведомо хуже любой piece-оценки. */
const UNK_PENALTY = -1e6;
/** ▁ — metaspace-маркер пробела в sentencepiece. */
const METASPACE = '\u2581';

/** Нормализация текста: приближение Precompiled charsmap + Replace " {2,}"→" " (см. шапку). */
export function normalizeText(text) {
  let s = String(text).normalize('NFKC');
  // Управляющие символы (кроме \t \n \r) — как в charsmap XLM-R.
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  s = s.replace(/ {2,}/g, ' ');
  return s;
}

/** Metaspace-претокенизация: пробельные последовательности → ▁, префикс ▁ если текст не начинается с пробела. */
export function metaspaceSplit(text) {
  const s = normalizeText(text);
  const withPrefix = /^\s/.test(s) ? s : METASPACE + s;
  const spaced = withPrefix.replace(/\s+/g, METASPACE);
  // Каждый piece — слово с ▁-префиксом (маркер границ SentencePiece): '▁привет', '▁мир'.
  return spaced.split(METASPACE).filter((p) => p.length > 0).map((p) => METASPACE + p);
}

/**
 * Создать токенизатор из tokenizer.json.
 * @param {string} tokenizerJsonPath путь к tokenizer.json (vendor/models/<model>/tokenizer.json)
 * @returns {{encode, decode, vocabSize, bosId, eosId, padId, unkId, dimHint}}
 */
export function createTokenizer(tokenizerJsonPath) {
  const t = JSON.parse(fs.readFileSync(tokenizerJsonPath, 'utf8'));
  if (!t.model || t.model.type !== 'Unigram') {
    throw new Error(`semantic-tokenizer: ожидается model.type=Unigram, получен ${t.model ? t.model.type : 'нет model'}`);
  }
  const idToToken = new Map();
  const tokenToId = new Map();
  const tokenScore = new Map();
  for (const [id, entry] of Object.entries(t.model.vocab)) {
    const numId = Number(id);
    const piece = entry[0];
    const score = entry[1];
    idToToken.set(numId, piece);
    tokenToId.set(piece, numId);
    tokenScore.set(piece, score);
  }
  const bosId = tokenToId.get(BOS);
  const eosId = tokenToId.get(EOS);
  const padId = tokenToId.get(PAD);
  const unkId = tokenToId.get(UNK);
  if (bosId === undefined || eosId === undefined || padId === undefined || unkId === undefined) {
    throw new Error('semantic-tokenizer: в vocab нет special-токенов <s>/</s>/<pad>/<unk>');
  }

  // Тrie piece'ов для Viterbi (special-токены не сегментируются).
  const root = new Map();
  /** Терминальный маркер — Symbol, чтобы не коллидировать с реальными символами piece'ов (включая '$'). */
  const TERM = Symbol('term');
  for (const piece of tokenToId.keys()) {
    if (SPECIALS.has(piece)) continue;
    let node = root;
    for (const ch of piece) {
      let next = node.get(ch);
      if (!next) { next = new Map(); node.set(ch, next); }
      node = next;
    }
    node.set(TERM, piece);
  }

  /** Viterbi-сегментация одного metaspace-piece → список token id. */
  function segment(piece) {
    const chars = [...piece];
    const n = chars.length;
    const dp = new Float64Array(n + 1).fill(-Infinity);
    const back = new Array(n + 1).fill(null);
    dp[0] = 0;
    for (let i = 0; i < n; i++) {
      if (dp[i] === -Infinity) continue;
      let node = root;
      let anyCand = false;
      for (let j = i; j < n; j++) {
        node = node.get(chars[j]);
        if (!node) break;
        const term = node.get(TERM);
        if (term !== undefined) {
          anyCand = true;
          const cand = dp[i] + tokenScore.get(term);
          if (cand > dp[j + 1]) { dp[j + 1] = cand; back[j + 1] = { from: i, id: tokenToId.get(term) }; }
        }
      }
      if (!anyCand) {
        // Из позиции i не выходит НИ один piece (символ или префикс непокрыт) → <unk> на символ i.
        // Гарантия: из каждой достижимой позиции есть переход → dp[n] всегда достижим, сегментация
        // не падает на редких символах (эмодзи, редкие письменности) — честная деградация в <unk>.
        const cand = dp[i] + UNK_PENALTY;
        if (cand > dp[i + 1]) { dp[i + 1] = cand; back[i + 1] = { from: i, id: unkId }; }
      }
    }
    const ids = [];
    for (let j = n; j > 0; ) {
      const b = back[j];
      if (!b) throw new Error(`semantic-tokenizer: внутренняя ошибка сегментации piece «${piece}» (недостижимая позиция ${j})`);
      ids.push(b.id);
      j = b.from;
    }
    ids.reverse();
    return ids;
  }

  /**
   * encode(text, {prefix?, maxLen?}) → числовые id (BOS ... EOS).
   * prefix — префикс e5: 'query: ' для запроса, 'passage: ' для чанка (обязателен для качества).
   * maxLen — обрезка до maxLen id (включая BOS/EOS), как truncation=True в sentence-transformers.
   */
  function encode(text, opts = {}) {
    const prefixed = opts.prefix ? String(opts.prefix) + String(text) : String(text);
    const pieces = metaspaceSplit(prefixed);
    const ids = [bosId];
    for (const p of pieces) {
      for (const id of segment(p)) ids.push(id);
    }
    ids.push(eosId);
    const maxLen = opts.maxLen;
    if (maxLen && ids.length > maxLen) {
      const kept = ids.slice(1, Math.max(1, maxLen - 1));
      ids.length = 0;
      ids.push(bosId, ...kept, eosId);
    }
    return ids;
  }

  /** decode(ids) → текст (для sanity-проверок; ▁ → пробел). */
  function decode(ids) {
    let s = '';
    for (const id of ids) {
      const piece = idToToken.get(id);
      if (piece === undefined) continue;
      if (piece === BOS || piece === EOS || piece === PAD) continue;
      s += piece.replaceAll(METASPACE, ' ');
    }
    return s.trim();
  }

  return {
    encode,
    decode,
    vocabSize: idToToken.size,
    bosId, eosId, padId, unkId,
  };
}
