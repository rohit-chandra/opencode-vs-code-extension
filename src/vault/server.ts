/**
 * The saved-secrets tool server (`dist/vaultServer.js`): a small stdio MCP server that each
 * engine starts when at least one secret is saved. It holds no secret values. Each tool call
 * goes over a local channel (a unix socket or named pipe, `OPENHUB_VAULT_SOCKET`, with the
 * token in `OPENHUB_VAULT_TOKEN`) to the extension host, which checks the rules, asks the
 * user when needed, makes the request and returns the scrubbed answer.
 *
 * Plain Node, no dependencies: newline-delimited JSON-RPC as MCP's stdio transport speaks it.
 */
import * as net from 'node:net';
import * as readline from 'node:readline';

const SOCKET = process.env.OPENHUB_VAULT_SOCKET ?? '';
const TOKEN = process.env.OPENHUB_VAULT_TOKEN ?? '';
const ENGINE = process.env.OPENHUB_VAULT_ENGINE ?? '';

const TOOLS = [
  {
    name: 'openhub_request',
    description:
      'Make an HTTPS request with a secret the user saved in OpenHub (a token, key or password). You never see the value: OpenHub adds it to the request itself (as the Authorization header unless the secret is set up otherwise), only for that secret\'s own site, and removes it from the answer. Use the name from the user\'s message ("[saved as NAME: ...]") or from openhub_saved_secrets. Do not set Authorization or Cookie headers yourself. Redirects are not followed. Changes (POST, PUT, PATCH, DELETE) and the first read of a site ask the user, so a call may wait for them.',
    inputSchema: {
      type: 'object',
      properties: {
        secret: { type: 'string', description: 'Name of the saved secret, e.g. wiki-pat' },
        method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        url: { type: 'string', description: 'Full https:// address on the secret\'s site' },
        headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Other headers (Content-Type, Accept…)' },
        body: { type: 'string', description: 'Request body, for POST, PUT and PATCH' },
      },
      required: ['secret', 'method', 'url'],
    },
  },
  {
    name: 'openhub_saved_secrets',
    description: 'List the secrets the user saved in OpenHub for agents to use: names and the one site each works on. Never the values.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + '\n');

let socket: net.Socket | undefined;
let nextId = 1;
const waiting = new Map<number, (r: { text: string; isError: boolean }) => void>();

function channel(): net.Socket {
  if (socket && !socket.destroyed) return socket;
  const s = net.createConnection(SOCKET);
  let buffer = '';
  s.setEncoding('utf8');
  s.on('data', (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      try {
        const r = JSON.parse(line) as { id: number; text: string; isError: boolean };
        waiting.get(r.id)?.({ text: String(r.text ?? ''), isError: r.isError === true });
        waiting.delete(r.id);
      } catch {
        /* ignore a broken line */
      }
    }
  });
  const fail = () => {
    for (const [id, done] of waiting) {
      done({ text: 'OpenHub is not reachable (the VS Code window was closed or reloaded). Ask the user to send the message again.', isError: true });
      waiting.delete(id);
    }
    socket = undefined;
  };
  s.on('error', fail);
  s.on('close', fail);
  socket = s;
  return s;
}

/** JSON-RPC id of each tool call → channel id, for cancellation. */
const running = new Map<string | number, number>();

function callHost(rpcId: string | number, tool: string, args: unknown): Promise<{ text: string; isError: boolean }> {
  if (!SOCKET || !TOKEN) return Promise.resolve({ text: 'This tool only works when started by OpenHub.', isError: true });
  const id = nextId++;
  running.set(rpcId, id);
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    channel().write(JSON.stringify({ token: TOKEN, id, tool, args, engine: ENGINE }) + '\n');
  }).finally(() => running.delete(rpcId)) as Promise<{ text: string; isError: boolean }>;
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg: { id?: string | number; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: (params?.protocolVersion as string) ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'openhub_vault', version: '1.0.0' } } });
  } else if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  } else if (method === 'tools/call') {
    const name = String(params?.name ?? '');
    if (!TOOLS.some((t) => t.name === name)) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${name}` } });
      return;
    }
    void callHost(id ?? 0, name, params?.arguments ?? {}).then((r) => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: r.text }], isError: r.isError } }));
  } else if (method === 'notifications/cancelled') {
    const ch = running.get((params?.requestId as string | number) ?? -1);
    if (ch !== undefined && socket) socket.write(JSON.stringify({ token: TOKEN, id: ch, cancel: true }) + '\n');
  } else if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (id !== undefined && method) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
rl.on('close', () => process.exit(0));
