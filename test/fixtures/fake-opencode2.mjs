// A stand-in for the parts of an OpenCode 2 server (`/api/*`) that take an account to
// exercise: browser sign-ins. The real server is driven in test/e2e/opencodeV2.test.ts; it
// cannot sign in to GitHub or ChatGPT in a test. Shapes are copied from a real 2.4 server.
import http from 'node:http';

const COPILOT_MODELS = ['gpt-6.2-sol', 'claude-sonnet-5.5'].map((id) => ({ id, modelID: id, providerID: 'github-copilot', type: 'chat', name: id, capabilities: { tools: true, input: ['text'], output: ['text'] }, variants: [], cost: [], status: 'active', enabled: true, limit: { context: 200000, output: 32000 } }));
const OPENAI_MODELS = [{ id: 'gpt-6.2', modelID: 'gpt-6.2', providerID: 'openai', type: 'chat', name: 'GPT-6.2', capabilities: { tools: true, input: ['text', 'image'], output: ['text'] }, variants: [{ id: 'low' }, { id: 'high' }], cost: [], status: 'active', enabled: true, limit: { context: 400000, output: 64000 } }];
const FREE_MODELS = [{ id: 'big-pickle', modelID: 'big-pickle', providerID: 'opencode', type: 'chat', name: 'Big Pickle', capabilities: { tools: true, input: ['text'], output: ['text'] }, variants: [], cost: [], status: 'active', enabled: true, limit: { context: 200000, output: 32000 } }];

export function createFakeOpencode2(options = {}) {
  const directory = options.directory ?? '/work/project';
  const state = {
    /** integration id -> connections */
    connections: { ...(options.connections ?? {}) },
    attempts: new Map(),
    requests: [],
    streams: new Set(),
    seq: 0,
  };
  const integrations = () => [
    { id: 'anthropic', name: 'Anthropic', methods: [{ type: 'key' }, { type: 'env', names: ['ANTHROPIC_API_KEY'] }], connections: state.connections.anthropic ?? [] },
    { id: 'azure', name: 'Azure', methods: [{ type: 'key', form: [{ key: 'resourceName', title: 'Enter Azure Resource Name', required: true, type: 'string', placeholder: 'e.g. my-models' }] }], connections: state.connections.azure ?? [] },
    { id: 'claude-agent', name: 'Claude Agent', methods: [{ id: 'claude-login', type: 'external', label: 'Claude Code login (claude auth login)' }], connections: state.connections['claude-agent'] ?? [] },
    {
      id: 'github-copilot',
      name: 'GitHub Copilot',
      methods: [
        { type: 'env', names: ['COPILOT_GITHUB_TOKEN'] },
        {
          id: 'device',
          type: 'oauth',
          label: 'Login with GitHub Copilot',
          form: [
            { key: 'deploymentType', title: 'Select GitHub deployment type', required: true, type: 'string', options: [{ value: 'github.com', label: 'GitHub.com', description: 'Public' }, { value: 'enterprise', label: 'GitHub Enterprise', description: 'Data residency or self-hosted' }] },
            { key: 'enterpriseUrl', title: 'Enter your GitHub Enterprise URL or domain', required: true, when: [{ key: 'deploymentType', op: 'eq', value: 'enterprise' }], type: 'string', placeholder: 'company.ghe.com or https://company.ghe.com' },
          ],
        },
      ],
      connections: state.connections['github-copilot'] ?? [],
    },
    { id: 'openai', name: 'OpenAI', methods: [{ type: 'key' }, { type: 'env', names: ['OPENAI_API_KEY'] }, { id: 'chatgpt-token-sharing', type: 'oauth', label: 'Sign in with ChatGPT' }], connections: state.connections.openai ?? [] },
    { id: 'opencode', name: 'OpenCode', methods: [{ type: 'key', label: 'API key (service account)' }, { id: 'device', type: 'oauth', label: 'OpenCode account', form: [{ key: 'server', hidden: true, type: 'string', format: 'uri', default: 'https://opencode.ai/console' }] }], connections: state.connections.opencode ?? [] },
  ];
  const connected = (id) => (state.connections[id] ?? []).length > 0;
  const models = () => [...FREE_MODELS, ...(connected('github-copilot') ? COPILOT_MODELS : []), ...(connected('openai') ? OPENAI_MODELS : [])];
  const providers = () => [{ id: 'opencode', name: 'OpenCode', activation: 'enabled' }, ...(connected('github-copilot') ? [{ id: 'github-copilot', integrationID: 'github-copilot', name: 'GitHub Copilot', activation: 'auto' }] : []), ...(connected('openai') ? [{ id: 'openai', integrationID: 'openai', name: 'OpenAI', activation: 'auto' }] : [])];
  const publish = (type, data = {}) => {
    const line = `data: ${JSON.stringify({ id: `evt_${++state.seq}`, created: Date.now(), type, location: { directory }, data })}\n\n`;
    for (const res of state.streams) res.write(line);
  };
  const connect = (id, method, label) => {
    state.connections[id] = [{ type: 'credential', id: `cred_${++state.seq}`, label, method }];
    publish('credential.updated', { integrationID: id, credentialID: state.connections[id][0].id });
    publish('integration.updated');
    publish('provider.updated');
    publish('model.updated');
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const send = (status, body) => {
      res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const located = (data) => ({ location: { directory }, data });
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      if (req.method !== 'GET') state.requests.push({ method: req.method, path: p, body });
      if (!p.startsWith('/api/')) {
        // Like the real server: anything else is its web app.
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<!doctype html><html><head><title>OpenCode</title></head></html>');
      }
      if (req.method === 'GET') {
        if (p === '/api/info') return send(200, { version: '2.4.3', pid: 1, urls: [], paths: { tmp: '/tmp' } });
        if (p === '/api/location') return send(200, { directory, project: { id: 'prj', directory, canonical: directory } });
        if (p === '/api/integration') return send(200, located(integrations()));
        if (p === '/api/model') return send(200, located(models()));
        if (p === '/api/model/default') return send(200, located(models()[0]));
        if (p === '/api/provider') return send(200, located(providers()));
        if (p === '/api/agent') return send(200, located([{ id: 'build', name: 'Build', mode: 'primary', hidden: false }]));
        if (p === '/api/command' || p === '/api/mcp') return send(200, located([]));
        if (p === '/api/session') return send(200, { data: [], cursor: {} });
        if (p === '/api/session/active') return send(200, { data: {} });
        if (p === '/api/event') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write(`data: ${JSON.stringify({ id: 'evt_0', type: 'server.connected', data: {} })}\n\n`);
          state.streams.add(res);
          req.on('close', () => state.streams.delete(res));
          return;
        }
      }
      const oauth = /^\/api\/integration\/([^/]+)\/connect\/oauth(?:\/([^/]+))?(\/complete)?$/.exec(p);
      if (oauth) {
        const [, id, attemptID, complete] = oauth;
        const integration = integrations().find((i) => i.id === id);
        if (!integration) return send(404, { _tag: 'IntegrationNotFoundError', integrationID: id, message: `Integration not found: ${id}` });
        if (req.method === 'POST' && !attemptID) {
          const method = integration.methods.find((m) => m.type === 'oauth' && m.id === body?.methodID);
          if (!method) return send(400, { _tag: 'InvalidRequestError', message: `Unknown method: ${body?.methodID}`, kind: 'integration_authorization' });
          for (const f of method.form ?? []) {
            const needed = f.required && (f.when ?? []).every((w) => body?.answer?.[w.key] === w.value);
            if (needed && body?.answer?.[f.key] === undefined) return send(400, { _tag: 'InvalidRequestError', message: `Missing required form field: ${f.key}`, kind: 'integration_authorization' });
          }
          const attempt = { attemptID: `con_${++state.seq}`, integration: id, status: 'pending', answer: body.answer };
          state.attempts.set(attempt.attemptID, attempt);
          const time = { created: Date.now(), expires: Date.now() + (options.expiresInMs ?? 600_000) };
          if (id === 'openai') return send(200, located({ attemptID: attempt.attemptID, url: 'https://auth.openai.example/authorize?state=abc', instructions: 'Sign in, then paste the authorization code.', mode: 'code', time }));
          return send(200, located({ attemptID: attempt.attemptID, url: id === 'github-copilot' ? 'https://github.com/login/device' : 'https://opencode.ai/console/device', instructions: 'Enter code: WXYZ-1234', mode: 'auto', time }));
        }
        const attempt = state.attempts.get(attemptID);
        if (!attempt) return send(404, { _tag: 'IntegrationAttemptNotFoundError', message: 'Attempt not found' });
        const time = { created: 0, expires: 0 };
        if (req.method === 'GET') return send(200, located({ status: attempt.status, ...(attempt.message ? { message: attempt.message } : {}), time }));
        if (req.method === 'DELETE') {
          attempt.status = 'cancelled';
          state.attempts.delete(attemptID);
          return send(204);
        }
        if (req.method === 'POST' && complete) {
          if (body?.code !== 'good-code') {
            attempt.status = 'failed';
            attempt.message = 'The authorization code was not accepted';
            return send(400, { _tag: 'InvalidRequestError', message: attempt.message, kind: 'integration_authorization' });
          }
          attempt.status = 'complete';
          connect(id, 'oauth', 'ChatGPT Plus');
          return send(204);
        }
      }
      const key = /^\/api\/integration\/([^/]+)\/connect\/(key|external)$/.exec(p);
      if (key && req.method === 'POST') {
        const integration = integrations().find((i) => i.id === key[1]);
        if (!integration) return send(404, { _tag: 'IntegrationNotFoundError', integrationID: key[1], message: `Integration not found: ${key[1]}` });
        connect(key[1], key[2], integration.name);
        return send(204);
      }
      send(404, { _tag: 'NotFound', message: `no route ${req.method} ${p}` });
    });
  });
  return {
    state,
    /** What the person does in the browser: approve (or refuse) the pending sign-in. */
    approve(label = 'octocat') {
      for (const a of state.attempts.values()) {
        if (a.status !== 'pending') continue;
        a.status = 'complete';
        connect(a.integration, 'oauth', label);
      }
    },
    refuse(message = 'Access was denied in the browser') {
      for (const a of state.attempts.values()) if (a.status === 'pending') Object.assign(a, { status: 'failed', message });
    },
    expire() {
      for (const a of state.attempts.values()) if (a.status === 'pending') a.status = 'expired';
    },
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => { for (const s of state.streams) s.end(); server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
