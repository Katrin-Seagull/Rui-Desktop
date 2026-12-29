// tools.js — реестр инструментов MVP. Все файловые операции — в path-jail.
// Результаты режутся pruneToolResult до записи в историю (см. loop.js).

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveInWorkspace, maskSecrets, checkCommandAllowed, readTextFileSmart } from './safety.js';
import { pruneToolResult } from './tokens.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Этап 4: «глазки» — нативные read-only тулзы поверх скриптов harness/scripts/eyes
// (копии harness/scratch/eyes: capture-window.ps1 — PrintWindow по HWND, ocr.ps1 — Tesseract).
const EYES_DIR = path.resolve(__dirname, '..', 'scripts', 'eyes');

const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_FILES = 200;
const MAX_SEARCH_MATCHES = 60;
// Этап 5: convert_doc — таймаут запроса к серверу конвертации хаба и потолок размера.
const CONVERT_DOC_TIMEOUT_MS = 45000;
const CONVERT_DOC_MAX_MB = 25;

function statLine(p, st) {
  const kind = st.isDirectory() ? 'dir ' : st.isFile() ? 'file' : '?';
  return `${kind}\t${st.size}\t${p}`;
}

export function buildTools(ctx) {
  const root = ctx.workspaceRoot;

  const tools = [
    {
      name: 'read_file',
      description: 'Прочитать текстовый файл (UTF-8). Можно точечно: offset (1-based строка) и limit (число строк).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь относительно рабочей папки или абсолютный внутри неё' },
          offset: { type: 'integer', description: 'Номер первой строки (1-based), необязательно' },
          limit: { type: 'integer', description: 'Сколько строк прочитать, необязательно' },
        },
        required: ['path'],
      },
      async execute(args) {
        const abs = resolveInWorkspace(args.path, root);
        const st = fs.statSync(abs);
        if (st.isDirectory()) throw new Error(`Это папка: ${args.path}. Используй list_dir.`);
        const text = readTextFileSmart(abs);
        // Бинарный маркер (как в search): нулевые байты = не текст, честно сообщаем.
        // Без него read_file возвращал utf8-мусор без пояснения (integration-аудит 25.12).
        if (text.includes('\0')) {
          return `Файл ${args.path} похож на бинарный (${st.size} байт, найдены нулевые байты). Для .docx/.pdf/архивов используй специализированный инструмент (например python-скрипт через run_pwsh).`;
        }
        const lines = text.split('\n');
        const offset = Math.max(1, args.offset || 1);
        const limit = args.limit || 2000;
        if (offset > lines.length) {
          return `Файл: ${args.path} (${lines.length} строк, ${st.size} байт; offset ${offset} за пределами файла — пусто)`;
        }
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        const header = `Файл: ${args.path} (${lines.length} строк, ${st.size} байт; показаны строки ${offset}–${offset - 1 + slice.length})\n`;
        // ВАЖНО: содержимое файла НЕ маскируем — это данные, а не логи. Маскировка
        // ломала целостность (git-SHA 40-hex превращались в 1a2b***abcd). Секреты из
        // файлов не «утекают»: модель и так видит содержимое; журнал аудита и ошибки
        // маскируются отдельно. Маскировка shell-вывода (run_pwsh) оставлена намеренно.
        return header + slice.map((l, i) => `${offset + i}| ${l}`).join('\n');
      },
    },
    {
      name: 'write_file',
      mutating: true,
      description: 'Записать/перезаписать текстовый файл (UTF-8). Создать недостающие папки.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string', description: 'Полное содержимое файла' },
        },
        required: ['path', 'content'],
      },
      async execute(args) {
        const abs = resolveInWorkspace(args.path, root);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, args.content, 'utf8');
        return `Записано: ${args.path} (${Buffer.byteLength(args.content)} байт)`;
      },
    },
    {
      name: 'edit_file',
      mutating: true,
      description: 'Точечная правка: заменить ровно одно вхождение old_string на new_string (литерал, не regex). Вхождение должно быть уникальным.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
      async execute(args) {
        const abs = resolveInWorkspace(args.path, root);
        const text = readTextFileSmart(abs);
        const first = text.indexOf(args.old_string);
        if (first < 0) throw new Error(`Строка не найдена: ${args.path}. Считай файл через read_file и сверь точно.`);
        if (text.indexOf(args.old_string, first + 1) >= 0) {
          throw new Error(`Вхождение не уникально (>=2 совпадений): ${args.path}. Дай больше контекста в old_string.`);
        }
        fs.writeFileSync(abs, text.slice(0, first) + args.new_string + text.slice(first + args.old_string.length), 'utf8');
        return `Правка применена: ${args.path} (заменено 1 вхождение, ${args.old_string.length} → ${args.new_string.length} симв.)`;
      },
    },
    {
      name: 'list_dir',
      description: 'Список файлов и папок (до 500 записей, с рекурсией на 1 уровень).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Папка (по умолчанию — корень рабочей области)' } },
      },
      async execute(args = {}) {
        const abs = resolveInWorkspace(args.path || '.', root);
        const st = fs.statSync(abs);
        if (!st.isDirectory()) return `Это файл: ${args.path}`;
        const entries = [];
        let capped = false;
        const walk = (dir, depth) => {
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entries.length >= MAX_LIST_ENTRIES) { capped = true; return; }
            const full = path.join(dir, e.name);
            let s;
            try { s = fs.statSync(full); } catch { continue; }
            entries.push(statLine(path.relative(root, full).replace(/\\/g, '/'), s));
            if (e.isDirectory() && depth < 1 && !e.name.startsWith('.') && e.name !== 'node_modules') walk(full, depth + 1);
          }
        };
        walk(abs, 0);
        const capNote = capped ? '\n[... лимит 500 записей — список МОЖЕТ БЫТЬ НЕПОЛНЫМ]' : '';
        return `Содержимое ${args.path || '.'} (${entries.length} записей):\n` + entries.join('\n') + capNote;
      },
    },
    {
      name: 'search',
      description: 'Поиск по содержимому файлов (regex, построчно). Исключает .git, node_modules, бинарники. Ограничение: 200 файлов, 60 совпадений.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Регулярное выражение' },
          path: { type: 'string', description: 'Подпапка (по умолчанию — корень)' },
          include: { type: 'string', description: 'Маска имени, например *.js или *.py' },
        },
        required: ['pattern'],
      },
      async execute(args) {
        let re;
        try { re = new RegExp(args.pattern, 'i'); } catch (e) { throw new Error(`Битый regex: ${e.message}`); }
        const base = resolveInWorkspace(args.path || '.', root);
        const hits = [];
        let filesScanned = 0;
        const skipDirs = new Set(['.git', 'node_modules', '.venv', '__pycache__', '_backups', 'sessions']);
        const walk = (dir) => {
          if (hits.length >= MAX_SEARCH_MATCHES || filesScanned >= MAX_SEARCH_FILES) return;
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (hits.length >= MAX_SEARCH_MATCHES || filesScanned >= MAX_SEARCH_FILES) return;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
              if (!skipDirs.has(e.name)) walk(full);
              continue;
            }
            if (args.include && !minimatchLike(e.name, args.include)) continue;
            let s;
            try { s = fs.statSync(full); } catch { continue; }
            if (s.size > 5 * 1024 * 1024) continue;
            filesScanned++;
            let text;
            try { text = readTextFileSmart(full); } catch { continue; }
            if (text.includes('\0')) continue; // бинарь
            const lines = text.split('\n');
            for (let i = 0; i < lines.length; i++) {
              if (re.test(lines[i])) {
                hits.push(`${path.relative(root, full).replace(/\\/g, '/')}:${i + 1}: ${lines[i].slice(0, 200)}`);
                if (hits.length >= MAX_SEARCH_MATCHES) break;
              }
            }
          }
        };
        walk(base);
        const matchLimit = hits.length >= MAX_SEARCH_MATCHES;
        const fileLimit = filesScanned >= MAX_SEARCH_FILES;
        const footer = matchLimit
          ? '\n[... выборка упёрлась в лимит совпадений — сузь pattern или path]'
          : fileLimit
            ? `\n(просканировано файлов: ${filesScanned} — упёрлись в лимит файлов, результат МОЖЕТ БЫТЬ НЕПОЛНЫМ)`
            : `\n(просканировано файлов: ${filesScanned})`;
        return hits.length ? hits.join('\n') + footer : 'Совпадений нет.' + footer;
      },
    },
    {
      name: 'run_pwsh',
      mutating: true,
      description: 'Выполнить команду в PowerShell (рабочая папка = корень рабочей области; таймаут и лимит вывода навязаны харнессом). Разрушительные команды блокируются.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Команда для pwsh -NoProfile -Command' },
          timeoutMs: { type: 'integer', description: 'Таймаут мс (максимум конфигурационный)' },
        },
        required: ['command'],
      },
      async execute(args) {
        const guard = checkCommandAllowed(args.command);
        if (!guard.allowed) {
          return `ОТКЛОНЕНО харнессом: ${guard.why}. Команда не выполнена. Если это осознанно — выполни вручную в своём терминале.`;
        }
        const timeout = Math.min(args.timeoutMs || ctx.commandTimeoutMs, ctx.commandTimeoutMs);
        const out = await runPwsh(args.command, root, timeout, ctx.commandOutputCapChars, ctx);
        return maskSecrets(out);
      },
    },
    // ---------- Этап 4: глазки (read-only; в Plan-режиме разрешены) ----------
    {
      name: 'screen_capture',
      description: 'Захват окна приложения в PNG (PrintWindow по имени процесса, без полного экрана). Read-only. Возвращает путь к скриншоту.',
      parameters: {
        type: 'object',
        properties: {
          processName: { type: 'string', description: 'Имя процесса с окном (по умолчанию rui-desktop)' },
          outPath: { type: 'string', description: 'Куда сохранить PNG (по умолчанию временный файл %TEMP%)' },
        },
      },
      async execute(args = {}) {
        const script = path.join(EYES_DIR, 'capture-window.ps1');
        if (!fs.existsSync(script)) return `ОШИБКА: скрипт захвата не найден: ${script}`;
        const outPath = String(args.outPath || path.join(process.env.TEMP || '.', `rui-cap-${Date.now()}.png`));
        const procName = String(args.processName || 'rui-desktop');
        // Не падаем: любой исход скрипта (NO WINDOW, PRINTWINDOW FAILED, таймаут) —
        // честный текст в результате инструмента.
        const res = await runPsFile(script, [procName, outPath], 60000);
        const out = (res.stdout || '').trim();
        if (res.code === 0 && out.startsWith('SAVED')) return `Скриншот сохранён: ${out}`;
        return `ОШИБКА ЗАХВАТА (код ${res.code ?? '?'}): ${out || res.stderr || res.error || 'нет вывода'}`;
      },
    },
    {
      name: 'screen_ocr',
      description: 'OCR изображения (Tesseract, rus+eng) по пути к PNG/JPG. Read-only. Возвращает путь и распознанный текст.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь к PNG/JPG со скриншотом (например, результат screen_capture)' },
          psm: { type: 'string', description: 'Режимы сегментации Tesseract через пробел (по умолчанию скриптовый "3 11")' },
        },
        required: ['path'],
      },
      async execute(args = {}) {
        const script = path.join(EYES_DIR, 'ocr.ps1');
        if (!fs.existsSync(script)) return `ОШИБКА: скрипт OCR не найден: ${script}`;
        if (!args.path) return 'ОШИБКА: укажи path — путь к PNG/JPG со скриншотом (сделай его через screen_capture).';
        const psArgs = ['-Path', String(args.path)];
        if (args.psm) psArgs.push('-Psm', String(args.psm));
        // Tesseract может отсутствовать — скрипт честно пишет подсказку и exit 1:
        // не роняем тулз, отдаём текст как понятную ошибку.
        const res = await runPsFile(script, psArgs, 180000);
        const out = (res.stdout || '').trim();
        if (res.code === 0) {
          return `Скриншот: ${args.path}\nРаспознанный текст:\n${out || '(пусто — текст не найден)'}`;
        }
        return `ОШИБКА OCR (код ${res.code ?? '?'}): ${out || res.stderr || res.error || 'нет вывода'}`;
      },
    },
    // ---------- Этап 5: конвертация документов через хаб (read-only) ----------
    {
      name: 'convert_doc',
      description: 'Конвертировать документ (.pdf/.docx/.xlsx/.pptx) в Markdown через сервер хаба (ai-hub). Read-only: локальные файлы НЕ мутируются. Возвращает Markdown-текст документа.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Абсолютный путь к файлу (.pdf/.docx/.xlsx/.pptx)' },
          maxMb: { type: 'number', description: 'Потолок размера в МБ (по умолчанию 25; может только понижать потолок)' },
        },
        required: ['path'],
      },
      async execute(args = {}) {
        const p = typeof args.path === 'string' ? args.path.trim() : '';
        if (!p) return 'ОШИБКА: укажи path — абсолютный путь к файлу (.pdf/.docx/.xlsx/.pptx).';
        if (!path.isAbsolute(p)) return `ОШИБКА: path должен быть абсолютным путём (получено: ${p}).`;
        const ext = path.extname(p).toLowerCase();
        const allowedExts = ['.pdf', '.docx', '.xlsx', '.pptx'];
        if (!allowedExts.includes(ext)) {
          return `расширение не поддерживается: ${ext || '(нет расширения)'} — разрешены .pdf, .docx, .xlsx, .pptx`;
        }
        let st;
        try { st = fs.statSync(p); } catch { return `файл не найден: ${p}`; }
        if (!st.isFile()) return `это не файл: ${p}`;
        // Потолок CONVERT_DOC_MAX_MB (25); maxMb может только ПОНИЗИТЬ потолок (не поднимать).
        const requestedMb = Number(args.maxMb);
        const capMb = Number.isFinite(requestedMb) && requestedMb > 0 ? Math.min(CONVERT_DOC_MAX_MB, requestedMb) : CONVERT_DOC_MAX_MB;
        const capBytes = Math.floor(capMb * 1024 * 1024);
        if (st.size > capBytes) {
          return `файл слишком большой: ${(st.size / 1048576).toFixed(1)} МБ > лимит ${capMb} МБ (${p})`;
        }
        // Хаб: url из cfg.hub (живая ссылка — мутируется POST /api/settings),
        // токен из cfg.hub.token ЛИБО secrets.json (hub.token). Ключ не логируем.
        const hubCfg = ctx.hubCfg && typeof ctx.hubCfg === 'object' ? ctx.hubCfg : {};
        const hubUrl = String(hubCfg.url || '').trim().replace(/\/+$/, '');
        if (!hubUrl) return 'сервер конвертации недоступен: hub.url не настроен (укажи его в настройках)';
        const secrets = ctx.secrets && typeof ctx.secrets === 'object' ? ctx.secrets : {};
        const hubToken = String(hubCfg.token || (secrets.hub && secrets.hub.token) || '').trim();
        const headers = {};
        if (hubToken) headers.Authorization = `Bearer ${hubToken}`;
        // multipart/form-data, поле file — FormData/Blob (встроенные в Node ≥18),
        // boundary fetch подставляет сам. Тело читаем в память (потолок 25 МБ).
        const fd = new FormData();
        fd.append('file', new Blob([fs.readFileSync(p)]), path.basename(p));
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), CONVERT_DOC_TIMEOUT_MS);
        let r;
        try {
          r = await fetch(`${hubUrl}/hub/tools/convert-doc`, {
            method: 'POST',
            headers,
            body: fd,
            signal: ctrl.signal,
          });
        } catch (e) {
          if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
            return `сервер конвертации недоступен: таймаут ${CONVERT_DOC_TIMEOUT_MS / 1000} с (${p})`;
          }
          const cause = e && e.cause && (e.cause.code || e.cause.message);
          return `сервер конвертации недоступен: ${(e && e.message) || e}${cause ? ` (${cause})` : ''}`;
        } finally {
          clearTimeout(timer);
        }
        if (!r.ok) {
          let detail = '';
          try { detail = (await r.text()).slice(0, 200); } catch { /* тело не читаем — не страшно */ }
          return `сервер конвертации недоступен: HTTP ${r.status}${detail ? ` — ${detail}` : ''}`;
        }
        let json;
        try { json = await r.json(); } catch {
          return 'сервер конвертации недоступен: невалидный JSON в ответе';
        }
        if (!json || json.ok !== true) {
          const why = json && (json.error || json.message) ? String(json.error || json.message) : 'без описания';
          return `сервер конвертации вернул ошибку: ${why.slice(0, 300)}`;
        }
        const md = typeof json.markdown === 'string' ? json.markdown : '';
        if (!md) return 'сервер конвертации вернул пустой markdown';
        // Обрезка по toolResultCapChars — та же pruneToolResult, что и в лупе (loop.js).
        const cap = Number(ctx.toolResultCapChars);
        if (Number.isFinite(cap) && cap > 0) return pruneToolResult(md, cap);
        return md;
      },
    },
  ];

  return tools;
}

function minimatchLike(name, pattern) {
  // Минимальный маск-матчер: *.js, *.py, rui*.js
  const re = new RegExp('^' + pattern.split('.').map(s => s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')).join('\\.') + '$', 'i');
  return re.test(name);
}

/**
 * Этап 4: запустить .ps1-скрипт глазков через powershell -NoProfile -ExecutionPolicy Bypass -File.
 * Никогда не бросает: любой исход (код возврата, ENOENT, таймаут) — объект с честными полями.
 * @returns {Promise<{stdout: string, stderr: string, code: number|null, error: string}>}
 */
function runPsFile(scriptPath, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } },
      (err, stdout, stderr) => {
        const out = String(stdout || '');
        const errOut = String(stderr || '');
        let code = 0;
        let error = '';
        if (err) {
          code = typeof err.code === 'number' ? err.code : 1;
          if (!out && !errOut) error = String(err.message).slice(0, 300);
        }
        resolve({ stdout: out, stderr: errOut, code, error });
      },
    );
  });
}

function runPwsh(command, cwd, timeoutMs, outCap, ctx) {
  // Шеллы по приоритету: pwsh (PS7) → powershell (5.1, есть всегда на Windows).
  // ENOENT на первом — переходим к следующему; удачный кэшируем в ctx.
  const shells = ctx.shellResolved ? [ctx.shellResolved] : ['pwsh', 'powershell'];
  return new Promise((resolve) => {
    const tryShell = (shell, rest) => {
      // UTF-8 преамбула: чтобы кириллица из дочернего процесса не превращалась в кракозябры.
      const wrapped = '$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + command;
      execFile(
        shell,
        ['-NoProfile', '-NonInteractive', '-Command', wrapped],
        { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } },
        (err, stdout, stderr) => {
          if (err && err.code === 'ENOENT' && rest.length) {
            tryShell(rest[0], rest.slice(1));
            return;
          }
          if (err && err.code === 'ENOENT') {
            resolve(`Шелл не найден: ${shell}. Установи pwsh или проверь PATH.`);
            return;
          }
          ctx.shellResolved = shell;
          const cap = (s) => (s.length > outCap ? s.slice(0, Math.floor(outCap * 0.7)) + `\n[... обрезано харнессом: всего ${s.length} симв.]\n` + s.slice(-Math.floor(outCap * 0.2)) : s);
          let out = '';
          if (stdout) out += stdout;
          if (stderr) out += (out ? '\n--- stderr ---\n' : '') + stderr;
          // Таймаут: err.killed/signal от execFile — честное сообщение со словом «таймаут»
          // (фикс 6 раунда 1: раньше было безликое «Команда завершилась ошибкой»).
          if (err && (err.killed || err.signal)) {
            const partial = out.trim() ? `\n--- частичный вывод ---\n${cap(out.slice(0, 500))}` : '';
            resolve(`Истёк таймаут команды (${timeoutMs} мс), процесс остановлен.${partial} Если нужно больше времени — увеличь safety.commandTimeoutMs в конфиге.`);
            return;
          }
          if (err && !stdout && !stderr) {
            resolve(`Команда завершилась ошибкой: ${maskSecrets(String(err.message).slice(0, 500))}`);
            return;
          }
          if (!out.trim()) out = '(пустой вывод, код возврата ' + (err ? 'ненулевой' : '0') + ')';
          resolve(cap(out));
        },
      );
    };
    tryShell(shells[0], shells.slice(1));
  });
}

/** OpenAI-формат tools для запроса к модели. */
export function toolsAsSchema(tools) {
  return tools.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}
