#!/usr/bin/env node
/**
 * Minimal MCP stdio fixture server (NDJSON JSON-RPC) for tests.
 * Tools: echo {text}, add {a,b}, die (exits immediately, no reply).
 */
import readline from 'readline';

console.error('echo-fixture starting');

const rl = readline.createInterface({ input: process.stdin, terminal: false });

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo the input text back',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add',
    description: 'Add two numbers',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'die',
    description: 'Exit the server immediately without responding',
    inputSchema: { type: 'object', properties: {} },
  },
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      reply({
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'echo-fixture', version: '0.0.1' },
      });
      break;
    case 'tools/list':
      reply({ tools: TOOLS });
      break;
    case 'tools/call': {
      const { name, arguments: args } = params ?? {};
      if (name === 'die') {
        process.exit(3);
      } else if (name === 'echo') {
        reply({
          content: [{ type: 'text', text: String(args?.text ?? '') }],
          structuredContent: { echo: args?.text ?? '' },
        });
      } else if (name === 'add') {
        const sum = Number(args?.a ?? 0) + Number(args?.b ?? 0);
        reply({ content: [{ type: 'text', text: String(sum) }] });
      } else {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } });
      }
      break;
    }
    case 'ping':
      reply({});
      break;
    default:
      if (id !== undefined && id !== null) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
  }
});
