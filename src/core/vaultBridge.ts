import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Logger } from './engine';
import type { EngineId } from '../shared/types';

/** How an engine starts the saved-secrets tool server (`dist/vaultServer.js`). */
export interface VaultLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Who called: the engine always, the session when the engine can tell (Direct BYOK and Copilot). */
export interface VaultCaller {
  engine: EngineId;
  sessionId?: string;
}

export type VaultTool = 'openhub_request' | 'openhub_saved_secrets';
export type VaultHandler = (caller: VaultCaller, tool: VaultTool, args: Record<string, unknown>, signal: AbortSignal) => Promise<{ text: string; isError: boolean }>;

const MAX_LINE = 8 * 1024 * 1024;

/**
 * The local channel between the tool server each engine starts and the extension host: a
 * unix socket in a private temporary folder (a named pipe on Windows), and a random token the
 * server must send with each call. The server holds no secret values; the host makes the
 * requests (see `vaultRequest.ts`).
 */
export class VaultBridge {
  private server: net.Server | undefined;
  private listening: Promise<void> | undefined;
  readonly address: string;
  private readonly token = 'v' + randomBytes(24).toString('hex');
  private dir: string | undefined;

  constructor(
    private readonly options: {
      log: Logger;
      /** Path of `dist/vaultServer.js`. */
      script: string;
      /** Runs the script: VS Code's own Node (`process.execPath` with `ELECTRON_RUN_AS_NODE`). */
      execPath?: string;
      /** Whether any secret is saved: without one, engines are started as before. */
      active: () => boolean;
      handler: VaultHandler;
    },
  ) {
    const id = randomBytes(8).toString('hex');
    if (process.platform === 'win32') this.address = `\\\\.\\pipe\\openhub-vault-${id}`;
    else {
      this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openhub-'));
      fs.chmodSync(this.dir, 0o700);
      this.address = path.join(this.dir, 'vault.sock');
    }
  }

  /** Start listening (once). */
  start(): Promise<void> {
    this.listening ??= new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => this.serve(socket));
      server.on('error', (err) => {
        this.options.log.warn(`Saved secrets: the local channel failed: ${err.message}`);
        reject(err);
      });
      server.listen(this.address, () => {
        if (process.platform !== 'win32') fs.chmodSync(this.address, 0o600);
        resolve();
      });
      this.server = server;
    });
    return this.listening;
  }

  /** What an engine adds to its MCP servers, or undefined when no secret is saved. */
  launch(engine: EngineId): VaultLaunch | undefined {
    if (!this.options.active()) return undefined;
    void this.start().catch(() => undefined);
    const execPath = this.options.execPath ?? process.execPath;
    return {
      command: execPath,
      args: [this.options.script],
      env: { ELECTRON_RUN_AS_NODE: '1', OPENHUB_VAULT_SOCKET: this.address, OPENHUB_VAULT_TOKEN: this.token, OPENHUB_VAULT_ENGINE: engine },
    };
  }

  private serve(socket: net.Socket): void {
    let buffer = '';
    const calls = new Map<number, AbortController>();
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return socket.destroy();
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        void this.answer(socket, line, calls);
      }
    });
    socket.on('close', () => {
      for (const c of calls.values()) c.abort();
    });
    socket.on('error', () => undefined);
  }

  private async answer(socket: net.Socket, line: string, calls: Map<number, AbortController>): Promise<void> {
    let msg: { token?: unknown; id?: unknown; tool?: unknown; args?: unknown; engine?: unknown; cancel?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const id = typeof msg.id === 'number' ? msg.id : -1;
    if (typeof msg.token !== 'string' || !sameToken(msg.token, this.token)) {
      socket.end(JSON.stringify({ id, text: 'Not allowed.', isError: true }) + '\n');
      return;
    }
    if (msg.cancel === true) {
      calls.get(id)?.abort();
      return;
    }
    const tool = msg.tool === 'openhub_saved_secrets' ? 'openhub_saved_secrets' : msg.tool === 'openhub_request' ? 'openhub_request' : undefined;
    const engine = typeof msg.engine === 'string' ? (msg.engine as EngineId) : undefined;
    if (!tool || !engine) {
      socket.write(JSON.stringify({ id, text: 'Unknown tool.', isError: true }) + '\n');
      return;
    }
    const abort = new AbortController();
    calls.set(id, abort);
    try {
      const r = await this.options.handler({ engine }, tool, (msg.args ?? {}) as Record<string, unknown>, abort.signal);
      if (!socket.destroyed) socket.write(JSON.stringify({ id, ...r }) + '\n');
    } catch (err) {
      if (!socket.destroyed) socket.write(JSON.stringify({ id, text: err instanceof Error ? err.message : String(err), isError: true }) + '\n');
    } finally {
      calls.delete(id);
    }
  }

  dispose(): void {
    this.server?.close();
    if (this.dir) fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
