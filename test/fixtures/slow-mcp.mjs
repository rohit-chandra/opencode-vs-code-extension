#!/usr/bin/env node
// An MCP server that is slow to start: it waits (SLOW_MCP_MS, default 1500 ms) and then behaves
// like mock-mcp.mjs. What it was sent in the meantime is answered once it is up.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const wait = Number(process.env.SLOW_MCP_MS ?? 1500);
const held = [];
const hold = (chunk) => held.push(chunk);
process.stdin.on('data', hold);
setTimeout(() => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./mock-mcp.mjs', import.meta.url))], { stdio: ['pipe', 'inherit', 'inherit'] });
  process.stdin.off('data', hold);
  for (const chunk of held) child.stdin.write(chunk);
  process.stdin.pipe(child.stdin);
  child.on('exit', (code) => process.exit(code ?? 0));
}, wait);
