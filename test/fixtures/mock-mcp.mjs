#!/usr/bin/env node
// Minimal stdio MCP server (newline-delimited JSON-RPC) for tests. Tools: echo, add, book.
// `book` asks the client for details first (MCP elicitation, `elicitation/create`) when the
// client declared that it can answer, and reports what came back: the action and the content.
// With MOCK_MCP_LOG set, each client's `initialize` capabilities are noted in that file.
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const tools = [
  { name: 'echo', description: 'Echo back the given text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'add', description: 'Add two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } },
  { name: 'book', description: 'Book a table; asks the user for the details', inputSchema: { type: 'object', properties: {} } },
];
/** What `book` asks for: one field of every kind the MCP spec allows (also in test/unit/elicitation.test.ts). */
const BOOK_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', title: 'Your name', minLength: 2, maxLength: 40 },
    email: { type: 'string', title: 'Email', format: 'email', description: 'For the confirmation' },
    guests: { type: 'integer', title: 'Guests', minimum: 1, maximum: 12, default: 2 },
    when: { type: 'string', title: 'Date', format: 'date' },
    seating: { type: 'string', title: 'Seating', enum: ['in', 'out'], enumNames: ['Inside', 'Outside'] },
    highChair: { type: 'boolean', title: 'High chair', default: false },
  },
  required: ['name', 'email', 'guests'],
};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
let canElicit = false;
let nextId = 0;
/** Requests this server sent to the client, by id: what to do with the answer. */
const waiting = new Map();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === undefined && msg.id !== undefined && waiting.has(msg.id)) {
    const done = waiting.get(msg.id);
    waiting.delete(msg.id);
    return done(msg);
  }
  if (msg.id === undefined) return; // notification
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      canElicit = !!msg.params?.capabilities?.elicitation;
      // MOCK_MCP_LOG: a file to note each client's name and what it said it can do, one JSON line per start.
      if (process.env.MOCK_MCP_LOG) appendFileSync(process.env.MOCK_MCP_LOG, JSON.stringify({ client: msg.params?.clientInfo?.name, capabilities: msg.params?.capabilities ?? {} }) + '\n');
      return reply({ protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1.0.0' } });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools });
    case 'tools/call': {
      const { name, arguments: args = {} } = msg.params ?? {};
      if (name === 'echo') return reply({ content: [{ type: 'text', text: `echo:${args.text}` }] });
      if (name === 'add') return reply({ content: [{ type: 'text', text: String(Number(args.a) + Number(args.b)) }] });
      if (name === 'book') {
        if (!canElicit) return reply({ content: [{ type: 'text', text: 'booking: the client cannot ask the user' }] });
        const id = `elicit-${++nextId}`;
        waiting.set(id, (answer) => {
          if (answer.error) return reply({ content: [{ type: 'text', text: `booking failed: ${answer.error.message}` }], isError: true });
          const r = answer.result ?? {};
          reply({ content: [{ type: 'text', text: `booking ${r.action}${r.content ? ` ${JSON.stringify(r.content)}` : ''}` }] });
        });
        return send({ jsonrpc: '2.0', id, method: 'elicitation/create', params: { message: 'Who is the table for?', requestedSchema: BOOK_SCHEMA } });
      }
      return reply({ content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true });
    }
    default:
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
});
