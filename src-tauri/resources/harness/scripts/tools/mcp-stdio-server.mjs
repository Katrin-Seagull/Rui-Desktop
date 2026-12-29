// mcp-stdio-server.mjs — P3.2: минифреймворк MCP stdio-серверов инструментов rui-harness.
//
// Транспорт — тот же, что у клиента src/mcp.js (P3.1): stdio, newline-delimited
// JSON-RPC 2.0 (по одному JSON-сообщению на строку), протокол 2025-06-18.
// Сервер описывается списком тулзов и запускается serve():
//
//   const srv = createMcpServer({ name: 'my-tools', version: '0.1.0', tools: [
//     { name: 'echo', description: '…', inputSchema: {…}, handler: async (args) => 'текст' },
//   ]});
//   serve(srv);
//
// Контракт результатов:
//   - handler возвращает строку → {content:[{type:'text',text}]};
//   - handler бросает ToolError → {content:[{type:'text',text:message}], isError:true}
//     (клиент P3.1 превратит это в честную ошибку для модели, луп не падает);
//   - любая иная ошибка → isError с обобщённым сообщением (сервер не падает);
//   - неизвестный тулз в tools/call → JSON-RPC error -32602;
//   - неизвестный метод → JSON-RPC error -32601; ping → пустой result;
//   - битый JSON-вход молча пропускается (сервер не должен падать на мусоре).
//
// ВНИМАНИЕ: stdout принадлежит только JSON-RPC. Вся диагностика — в stderr.
// Вызовы tools/call сериализуются (один за раз) — предсказуемость важнее
// параллелизма: тулзы ходят в сеть/дочерние процессы, а клиент и так зовёт
// последовательно.

import readline from 'node:readline';

/** Зафиксированная версия протокола (зеркало src/mcp.js). */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

/** Ошибка тулза с честным сообщением для модели (→ isError:true). */
export class ToolError extends Error {
  constructor(message, code = 'tool_error') {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

/**
 * Создать MCP-сервер (не запускать).
 * @param {object} spec — {name, version?, tools: [{name, description, inputSchema, handler}]}
 */
export function createMcpServer({ name, version = '0.1.0', tools = [] } = {}) {
  if (!name || typeof name !== 'string') throw new Error('createMcpServer: нужно имя сервера');
  for (const t of tools) {
    if (!t || typeof t.name !== 'string' || typeof t.handler !== 'function') {
      throw new Error(`createMcpServer: некорректное описание тулза (${t && t.name})`);
    }
  }
  const byName = new Map(tools.map((t) => [t.name, t]));
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const log = (s) => process.stderr.write(String(s).replace(/\n+$/, '') + '\n');

  let callChain = Promise.resolve(); // сериализация tools/call

  async function dispatch(msg) {
    const { method, id, params } = msg || {};
    const isRequest = id !== undefined && id !== null;

    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name, version },
        },
      });
      return;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return; // уведомления — без ответа
    if (method === 'ping') {
      if (isRequest) send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          tools: tools.map((t) => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || { type: 'object', properties: {} } })),
        },
      });
      return;
    }
    if (method === 'tools/call') {
      const toolName = params && params.name;
      const tool = byName.get(toolName);
      if (!tool) {
        if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32602, message: `тулз не найден: ${toolName}` } });
        return;
      }
      const args = (params && params.arguments) || {};
      // Сериализация: каждый следующий вызов — после предыдущего (успех или ошибка).
      callChain = callChain.then(async () => {
        let result;
        try {
          const out = await tool.handler(args);
          const text = typeof out === 'string' ? out : JSON.stringify(out);
          result = { content: [{ type: 'text', text }] };
        } catch (e) {
          if (e instanceof ToolError) {
            result = { content: [{ type: 'text', text: e.message }], isError: true };
          } else {
            log(`[mcp-server:${name}] внутренняя ошибка тулза «${toolName}»: ${(e && e.stack) || e}`);
            result = { content: [{ type: 'text', text: `внутренняя ошибка сервера «${name}»: ${(e && e.message) || e}` }], isError: true };
          }
        }
        send({ jsonrpc: '2.0', id, result });
      });
      await callChain;
      callChain = Promise.resolve();
      return;
    }
    // Прочие методы (запросы сервера и т.п.) не поддерживаем.
    if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `метод не поддерживается: ${method}` } });
  }

  return { name, version, tools, send, log, dispatch };
}

/** Запустить сервер: readline по stdin → dispatch; при закрытии stdin — выход. */
export function serve(server) {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return; // битый вход — молча пропускаем (сервер не должен падать)
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    Promise.resolve(server.dispatch(msg)).catch((e) => server.log(`[mcp-server:${server.name}] сбой обработки: ${(e && e.message) || e}`));
  });
  rl.on('close', () => process.exit(0));
  process.on('uncaughtException', (e) => server.log(`[mcp-server:${server.name}] uncaught: ${(e && e.stack) || e}`));
  process.on('unhandledRejection', (e) => server.log(`[mcp-server:${server.name}] unhandled rejection: ${(e && e.message) || e}`));
}