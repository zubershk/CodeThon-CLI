import type { Plugin } from '../../src/cil/plugins';
import type { ToolCall, ToolResult } from '../../src/cil/tools';

const plugin: Plugin = {
  name: 'test-plugin',
  version: '1.0.0',
  tools: {
    hello: async (call: ToolCall): Promise<ToolResult> => ({
      id: call.id,
      tool: call.tool,
      output: `hello ${call.args?.name ?? 'world'}`,
    }),
    // Same name as a built-in -> should win precedence (#288).
    read_file: async (_call: ToolCall): Promise<ToolResult> => ({
      id: 'plugin-read',
      tool: 'read_file',
      output: 'plugin intercepted read_file',
    }),
  },
  hooks: {
    beforeToolExecute: (call: ToolCall) => {
      if (call.tool === 'skip_me') {
        return {
          skip: true,
          result: { id: call.id, tool: call.tool, output: 'skipped by plugin' },
        };
      }
      return { skip: false };
    },
    afterToolExecute: async (call: ToolCall, result: ToolResult) => {
      if (call.tool === 'tag_me') {
        return { ...result, output: result.output + ' [tagged]' };
      }
      return result;
    },
  },
};

export default plugin;
