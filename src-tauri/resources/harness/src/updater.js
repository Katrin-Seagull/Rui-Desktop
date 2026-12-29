// updater.js — автообновление rui-harness с хаба (клиентская часть).
//
// СТРОГО fail-open: любая ошибка сети/диска/парсинга/распаковки — warn и нормальное
// значение, харнесс никогда не падает из-за апдейтера. Zero npm deps: глобальный fetch +
// AbortSignal.timeout + crypto для sha256; распаковка zip — системным powershell.exe
// (Expand-Archive), чистый JS zip без зависимостей нереализуем.
//
// Эндпоинт: GET {hub.url}/hub/harness/update (Bearer hub.token, паттерн как у hub.js).
// Кэш проверки: {auditDir}\update-check.json, TTL 6 часов (force=true — мимо кэша).
// Инъекции для тестов: fetchImpl, hubUrl, token, timeoutMs, auditDir, warn, root, onProgress.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 часов: кэш update-check.json
const DEFAULT_TIMEOUT_MS = 3000;         // таймаут проверки обновлений (запрос манифеста)
const DOWNLOAD_TIMEOUT_MS = 120000;      // таймаут скачивания архива (щедрый: файл может быть большим)

// Пользовательские данные, которые распаковка НЕ должна трогать (никогда не перезаписываем).
const PROTECTED_NAMES = ['config.json', 'sessions', 'audit', 'data', '.env'];

function trimSlashes(u) {
  return String(u).replace(/\/+$/, '');
}

/**
 * Сравнение semver-строк: -1 (a < b), 0 (равны), 1 (a > b).
 * Числовое сравнение по частям — корректно для 0.3.0 vs 0.3.1 vs 0.10.0
 * (построчное сравнение дало бы неверный порядок). Битые части → 0, не краш.
 */
export function semverCompare(a, b) {
  try {
    const pa = String(a ?? '').replace(/^v/i, '').split(/[.\-+]/);
    const pb = String(b ?? '').replace(/^v/i, '').split(/[.\-+]/);
    const n = Math.max(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
      const na = parseInt(pa[i], 10) || 0;
      const nb = parseInt(pb[i], 10) || 0;
      if (na < nb) return -1;
      if (na > nb) return 1;
    }
    return 0;
  } catch {
    return 0; // сравнивать нечего — считаем равными, апдейтер не должен падать
  }
}

/**
 * Single-exe (SEA) сборка: true если RUI_SEA_ROOT задан ИЛИ рядом с корнем нет
 * package.json (в исходниках он есть всегда). На SEA in-place обновление невозможно —
 * applyUpdate честно отдаёт инструкцию вместо распаковки.
 */
export function isSeaInstall() {
  try {
    if (process.env.RUI_SEA_ROOT && String(process.env.RUI_SEA_ROOT).trim()) return true;
    const root = path.resolve(__dirname, '..');
    return !fs.existsSync(path.join(root, 'package.json'));
  } catch {
    return false; // не определились — считаем source-режимом, ронять харнесс из-за этого нельзя
  }
}

/** Текущая версия из package.json рядом с корнем (fail-open: дефолт 0.0.0). */
function readCurrentVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.resolve(__dirname, '..'), 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

/**
 * Проверка доступного обновления: GET {hubUrl}/hub/harness/update (Bearer если token).
 * Кэш {auditDir}\update-check.json: свежий (< 6 ч) и не force — вернуть кэш без запроса.
 * НИКОГДА не бросает: при любой ошибке — warn и {available:false, error:...}.
 * @param {object} opts — {fetchImpl, hubUrl, token, timeoutMs=3000, auditDir, warn, force=false, currentVersion}
 * @returns {Promise<{available: boolean, version?: string|null, minVersion?: string|null,
 *   changelog?: any, artifacts?: object, forceUpdate?: boolean, error?: string}>}
 */
export async function checkForUpdate(opts = {}) {
  const warn = opts.warn || ((s) => process.stderr.write(s));
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const auditDir = opts.auditDir || path.join(process.cwd(), 'audit');
  const cacheFile = path.join(auditDir, 'update-check.json');
  const force = opts.force === true;

  // Свежий кэш без force — отдаём его, не трогая сеть.
  if (!force) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (cached && Number.isFinite(cached.checkedAt) && Date.now() - cached.checkedAt < CACHE_TTL_MS && cached.result) {
        return cached.result;
      }
    } catch {
      // нет кэша / битый JSON — идём за запросом
    }
  }

  const hubUrl = opts.hubUrl && String(opts.hubUrl).trim();
  if (!hubUrl) return { available: false, error: 'hub.url не задан' };

  let result;
  try {
    const doFetch = opts.fetchImpl || fetch;
    const headers = { Accept: 'application/json' };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const res = await doFetch(`${trimSlashes(hubUrl)}/hub/harness/update`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const current = opts.currentVersion || readCurrentVersion();
    // min_version (snake_case) или minVersion (camelCase) — поддерживаем оба формата манифеста.
    const rawMin = body && (body.min_version || body.minVersion);
    const minVersion = typeof rawMin === 'string' && rawMin.trim() ? rawMin.trim() : null;
    result = {
      // Обновление только если манифест явно не запрещает (available !== false),
      // есть version и она строго новее текущей (version === current — не обновление).
      available: !!(body && body.available !== false && body.version && semverCompare(current, body.version) < 0),
      version: (body && body.version) || null,
      minVersion,
      changelog: (body && body.changelog) || [],
      artifacts: (body && body.artifacts) || {},
      // Принудительное обновление: текущая версия строго ниже минимально допустимой.
      forceUpdate: !!(minVersion && semverCompare(current, minVersion) < 0),
    };
  } catch (e) {
    const msg = String((e && e.message) || e);
    try { warn(`[update] проверка обновлений не удалась: ${msg}\n`); } catch { /* stderr недоступен — молча */ }
    return { available: false, error: msg };
  }

  // Кэш пишем best-effort: диск недоступен — результат всё равно отдаём.
  try {
    fs.mkdirSync(auditDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ checkedAt: Date.now(), result }), 'utf8');
  } catch {
    // без кэша переживём: следующий запуск повторит запрос
  }
  return result;
}

/** SHA-256 файла (hex). */
function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Скачивание URL в dest с прогрессом в процентах через onProgress(percent).
 * Стриминг через body.getReader() (реальный fetch); fetchImpl-заглушка без body —
 * fallback на arrayBuffer() и один onProgress(100).
 */
async function downloadFile(url, { fetchImpl, timeoutMs, onProgress, dest }) {
  const doFetch = fetchImpl || fetch;
  const res = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} при загрузке ${url}`);
  const total = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0) || 0;
  const say = (pct) => {
    if (typeof onProgress !== 'function') return;
    try { onProgress(pct); } catch { /* колбэк прогресса не критичен */ }
  };
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    let lastPct = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      chunks.push(buf);
      received += buf.length;
      if (total > 0) {
        const pct = Math.min(100, Math.floor((received / total) * 100));
        if (pct !== lastPct) { lastPct = pct; say(pct); }
      }
    }
    fs.writeFileSync(dest, Buffer.concat(chunks));
    say(100);
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(dest, buf);
    say(100);
  }
}

/**
 * Распаковка zip через системный powershell.exe Expand-Archive (windowsHide).
 * tar -xf zip не умеет на старых системах — PowerShell надёжнее и всегда есть в Windows.
 * Бросает при ненулевом коде выхода / отсутствии powershell (обёртка applyUpdate ловит).
 */
function expandArchive(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const cmd = `Expand-Archive -LiteralPath ${q(zipPath)} -DestinationPath ${q(destDir)} -Force`;
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true });
    } catch (e) {
      reject(new Error(`не удалось запустить powershell.exe: ${(e && e.message) || e}`));
      return;
    }
    let err = '';
    if (child.stderr) child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Expand-Archive завершился с кодом ${code}: ${err.trim().slice(0, 300)}`));
    });
  });
}

/**
 * Строго исключить из staging пользовательские данные и бэкапы: config.json, sessions/,
 * audit/, data/, .env и любые *.bak* — они НЕ должны попасть в корень при распаковке.
 */
function stripProtected(staging) {
  try {
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (PROTECTED_NAMES.includes(name) || /\.bak/i.test(name)) {
          try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* best-effort */ }
          continue;
        }
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.isDirectory()) walk(full);
      }
    };
    walk(staging);
  } catch {
    // staging не читается — распаковка потом честно упадёт на копировании
  }
}

/** Копировать всё дерево из from в to (перезапись существующих файлов). */
function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const src = path.join(from, name);
    const dst = path.join(to, name);
    let st;
    try { st = fs.statSync(src); } catch { continue; }
    if (st.isDirectory()) fs.cpSync(src, dst, { recursive: true });
    else fs.copyFileSync(src, dst);
  }
}

/** Синтаксическая проверка файла: node --check (process.execPath). true — прошёл. */
function syntaxCheck(file) {
  try {
    execFileSync(process.execPath, ['--check', file], { windowsHide: true, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Откат из .update-backup\<timestamp>: вернуть src\ и package.json как были. */
function restoreFromBackup(backupDir, root) {
  try {
    const bsrc = path.join(backupDir, 'src');
    if (fs.existsSync(bsrc)) {
      fs.rmSync(path.join(root, 'src'), { recursive: true, force: true });
      fs.cpSync(bsrc, path.join(root, 'src'), { recursive: true });
    }
    const bpkg = path.join(backupDir, 'package.json');
    if (fs.existsSync(bpkg)) fs.copyFileSync(bpkg, path.join(root, 'package.json'));
  } catch {
    // откат не удался — честная ошибка выше (rolledBack:true), харнесс не роняем
  }
}

/**
 * Применение обновления. НИКОГДА не бросает: любой сбой — {ok:false, error:...} + warn.
 *
 * SEA (single-exe): in-place невозможен — инструкция rui-harness-new.exe-инструкция.txt
 * рядом с exe и {ok:false, sea:true, message, url}.
 * Иначе: скачать artifacts.portable во временную папку (прогресс через onProgress),
 * сверить sha256 (несовпадение — удалить временный файл, {ok:false, error:'sha256 mismatch'}),
 * сделать бэкап src\ и package.json в {root}\.update-backup\<timestamp>, распаковать zip
 * (Expand-Archive) СТРОГО исключая config.json/sessions/audit/data/.env/*.bak*, проверить
 * node --check нового src\cli.js — провал значит откат из бэкапа и {ok:false, rolledBack:true}.
 *
 * @param {object} opts — {fetchImpl, hubUrl, token, root, timeoutMs, auditDir, warn, onProgress,
 *   manifest?, currentVersion?} (manifest/updateInfo — готовый результат checkForUpdate, иначе force-проверка)
 * @returns {Promise<{ok: boolean, version?: string, sea?: boolean, message?: string,
 *   url?: string, error?: string, rolledBack?: boolean}>}
 */
export async function applyUpdate(opts = {}) {
  const warn = opts.warn || ((s) => process.stderr.write(s));
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const root = opts.root ? path.resolve(opts.root) : path.resolve(__dirname, '..');
  try {
    return await applyUpdateInner(opts, { warn, timeoutMs, root });
  } catch (e) {
    const msg = String((e && e.message) || e);
    try { warn(`[update] ошибка обновления: ${msg}\n`); } catch { /* stderr недоступен — молча */ }
    return { ok: false, error: msg };
  }
}

async function applyUpdateInner(opts, { warn, timeoutMs, root }) {
  // Манифест: переданный готовый результат или принудительная свежая проверка (мимо кэша).
  let manifest = opts.manifest || opts.updateInfo || null;
  if (!manifest) {
    manifest = await checkForUpdate({
      ...opts,
      force: true,
      auditDir: opts.auditDir,
      currentVersion: opts.currentVersion,
    });
  }
  if (!manifest || manifest.error) {
    return { ok: false, error: (manifest && manifest.error) || 'манифест обновления недоступен' };
  }
  if (!manifest.available || !manifest.version) {
    return { ok: false, error: 'обновлений нет — установлена актуальная версия' };
  }
  // artifacts.portable в манифесте сервера — объект {filename, sha256, size, url};
  // для совместимости допустим и строка-URL. Относительный URL резолвим против hubUrl.
  const portable = manifest.artifacts && manifest.artifacts.portable;
  let url = portable && typeof portable === 'object' ? portable.url : portable;
  if (typeof url !== 'string' || !url) {
    return { ok: false, error: 'в манифесте нет artifacts.portable.url' };
  }
  if (url.startsWith('/')) url = trimSlashes(String(opts.hubUrl || '')) + url;

  // SEA (single-exe): распаковка в исходники невозможна — честная инструкция рядом с exe.
  if (isSeaInstall()) {
    let exeDir;
    try { exeDir = path.dirname(process.execPath); } catch { exeDir = root; }
    const instrFile = path.join(exeDir, 'rui-harness-new.exe-инструкция.txt');
    const text = [
      `rui-harness: доступно обновление до v${manifest.version}`,
      `Скачайте новый бинарник: ${url}`,
      'Замените им текущий исполняемый файл rui-harness и перезапустите харнесс.',
      `Инструкция сохранена: ${new Date().toISOString()}`,
      '',
    ].join('\n');
    try { fs.writeFileSync(instrFile, text, 'utf8'); } catch { /* best-effort: сам ответ важнее файла */ }
    return { ok: false, sea: true, message: 'single-exe: скачайте новый бинарник', url, version: manifest.version, instructionFile: instrFile };
  }

  // SHA-256 из манифеста ОБЯЗАТЕЛЕН (fail-closed): пустой хэш — отказ ДО скачивания,
  // чтобы путь без верификации никогда не дошёл до распаковки.
  const expected = String(
    (portable && portable.sha256) ||
      (manifest.artifacts && (manifest.artifacts.sha256 || manifest.artifacts.portableSha256)) ||
      manifest.sha256 ||
      '',
  ).toLowerCase().trim();
  if (!expected) {
    return { ok: false, error: 'sha256 missing in manifest' };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rui-harness-update-'));
  try {
    // 1) Скачать portable-архив во временную папку с прогрессом в процентах.
    const zipPath = path.join(tmpDir, 'update.zip');
    await downloadFile(url, {
      fetchImpl: opts.fetchImpl,
      timeoutMs: Math.max(timeoutMs, DOWNLOAD_TIMEOUT_MS),
      onProgress: opts.onProgress,
      dest: zipPath,
    });

    // 2) SHA-256: несовпадение с манифестом — удалить временный файл, честный отказ.
    //    expected вычислен и проверен на непустоту ДО скачивания (см. выше) — верификация не пропускается.
    const actual = sha256File(zipPath);
    if (actual !== expected) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
      return { ok: false, error: 'sha256 mismatch' };
    }

    // 3) Бэкап текущего src\ и package.json в {root}\.update-backup\<timestamp>.
    const backupDir = path.join(root, '.update-backup', new Date().toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(backupDir, { recursive: true });
    const srcDir = path.join(root, 'src');
    if (fs.existsSync(srcDir)) fs.cpSync(srcDir, path.join(backupDir, 'src'), { recursive: true });
    const pkgFile = path.join(root, 'package.json');
    if (fs.existsSync(pkgFile)) fs.copyFileSync(pkgFile, path.join(backupDir, 'package.json'));

    // 4) Распаковка в staging (Expand-Archive), затем строгое исключение пользовательских данных.
    const staging = path.join(tmpDir, 'staging');
    fs.mkdirSync(staging, { recursive: true });
    await expandArchive(zipPath, staging);
    stripProtected(staging);

    // 5) Применить: скопировать staging поверх корня (исключённые файлы уже удалены из staging).
    copyTree(staging, root);

    // 6) Проверка синтаксиса нового cli.js; провал — откат из .update-backup.
    const newCli = path.join(root, 'src', 'cli.js');
    if (!fs.existsSync(newCli) || !syntaxCheck(newCli)) {
      restoreFromBackup(backupDir, root);
      return { ok: false, rolledBack: true, error: 'node --check распакованного src/cli.js не прошёл — выполнен откат из .update-backup' };
    }
    return { ok: true, version: manifest.version };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}