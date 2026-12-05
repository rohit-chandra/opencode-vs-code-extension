import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/** What to do with a request instead of passing it on. */
export type Fault = { status: number; body?: string } | { json: unknown } | { delayMs: number };

/**
 * A reverse proxy in front of a real opencode server that can make chosen requests fail,
 * answer with something else or take long. It is how the tests reproduce a server that is
 * too busy to answer just after it started, without faking the server itself.
 */
export async function startFaultProxy(target: string): Promise<{ url: string; requests: string[]; fault: ((method: string, pathname: string) => Fault | undefined) | undefined; close(): Promise<void> }> {
  const upstream = new URL(target);
  const sockets = new Set<Socket>();
  const proxy = {
    url: '',
    requests: [] as string[],
    fault: undefined as ((method: string, pathname: string) => Fault | undefined) | undefined,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    const method = req.method ?? 'GET';
    proxy.requests.push(`${method} ${pathname}`);
    const fault = proxy.fault?.(method, pathname);
    const forward = () => {
      const out = http.request({ hostname: upstream.hostname, port: upstream.port, path: req.url, method, headers: { ...req.headers, host: upstream.host } }, (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      });
      out.on('error', () => res.destroy());
      res.on('close', () => out.destroy());
      req.pipe(out);
    };
    if (!fault) return forward();
    if ('delayMs' in fault) return void setTimeout(forward, fault.delayMs);
    req.resume();
    if ('json' in fault) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify(fault.json));
    }
    res.writeHead(fault.status, { 'content-type': 'text/plain' });
    res.end(fault.body ?? 'injected failure');
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  proxy.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return proxy;
}
