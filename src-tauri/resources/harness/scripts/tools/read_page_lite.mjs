// read_page_lite.mjs — BUNDLE (Этап 4): лёгкий read-page на чистом Node fetch.
//
// Зачем: полный read_page.mjs тянет Python-воркер trafilatura (HARNESS_PYTHON),
// а в автономный .exe Python не входит. Здесь — минимальное извлечение текста
// страницы без внешних зависимостей: fetch → очистка HTML → текст + заголовок.
// Тяжёлый парсинг документов (docx/xlsx/pdf) и голос в бандл не входят — они
// идут через сервер (hub-прокси демона).
//
// Транспорт — тот же минифреймворк, что у остальных stdio-серверов (mcp-stdio-server.mjs).
import { createMcpServer, serve, ToolError } from './mcp-stdio-server.mjs';

const TIMEOUT_MS = 20000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_CHARS = 20000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) rui-harness-read-page-lite/1.0';

/** Запрет приватных/служебных адресов (зеркало духа denyPrivateNetworks из tools.config). */
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (h.startsWith('::1') || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  return false;
}

/** HTML → компактный текст: заголовки/абзацы/списки → переносы строк, теги снимаются. */
function htmlToText(html) {
  let s = String(html);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const title = (s.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  s = s.replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<h([1-6])[^>]*>/gi, '\n## ')
    .replace(/<[^>]+>/g, ' ');
  // сущности — минимальный набор
  s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  s = s.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  return { title: title.replace(/\s+/g, ' ').trim(), text: s };
}

const srv = createMcpServer({
  name: 'read-page-lite',
  version: '1.0.0',
  tools: [
    {
      name: 'read_page',
      description: 'Прочитать веб-страницу и вернуть её текст в Markdown-подобном виде (лёгкий Node-fallback без Python). Вход: url (http/https). Приватные IP и служебные адреса запрещены.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'HTTP(S)-адрес страницы' },
          maxChars: { type: 'number', description: 'Потолок текста (по умолчанию 20000)' },
        },
        required: ['url'],
      },
      handler: async (args) => {
        const url = String((args && args.url) || '').trim();
        if (!/^https?:\/\//i.test(url)) throw new ToolError('read_page_lite: нужен url со схемой http/https', 'bad_url');
        let u;
        try { u = new URL(url); } catch { throw new ToolError('read_page_lite: некорректный url', 'bad_url'); }
        if (isPrivateHost(u.hostname)) throw new ToolError('read_page_lite: приватные и служебные адреса запрещены', 'url_denied');
        const cap = Number(args && args.maxChars) > 0 ? Math.min(Number(args.maxChars), MAX_CHARS) : MAX_CHARS;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
        let res;
        try {
          res = await fetch(u.href, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': UA, 'Accept': 'text/html,*/*' } });
        } catch (e) {
          throw new ToolError('read_page_lite: fetch не удался: ' + (e && e.message), 'fetch_error');
        } finally {
          clearTimeout(timer);
        }
        if (!res.ok) throw new ToolError('read_page_lite: HTTP ' + res.status, 'http_error');
        const buf = Buffer.from(await res.arrayBuffer());
        const html = buf.subarray(0, MAX_BYTES).toString('utf8');
        const { title, text } = htmlToText(html);
        const out = (title ? '# ' + title + '\n\n' : '') + (text || '(страница не дала текста — возможно, рендер на клиенте)');
        return out.length > cap ? out.slice(0, cap) + '\n…[обрезано по maxChars]' : out;
      },
    },
  ],
});

serve(srv);