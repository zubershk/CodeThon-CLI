import { TOOL_DEFINITIONS } from './tools';
import type { ToolCall } from './tools';

/**
 * The single text-protocol adapter for models without native tool calling.
 * JobLoop and BaseAgent both parse through here — this is the only
 * `TOOL_CALL:` parser in src. Native-capable providers never touch it.
 */
export function parseTextToolCalls(content: string): ToolCall[] {
  const calls: ToolCall[] = [];
  const regex = /TOOL_CALL:\s*(\{[\s\S]*?\})(?=\n|$)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    try {
      const parsed = JSON.parse(match[1]);
      if (parsed.tool && parsed.id) {
        calls.push({ id: parsed.id, tool: parsed.tool, args: parsed.args || {} });
      }
    } catch {
      /* skip malformed */
    }
  }
  return calls;
}

export function formatTextToolDefinitions(): string {
  return TOOL_DEFINITIONS.map((def) => {
    const params = Object.entries(def.parameters as Record<string, { type?: string; description?: string }>)
      .map(([name, spec]) => `${name} (${spec.type || 'string'}${spec.description ? `: ${spec.description}` : ''})`)
      .join(', ');
    return `- ${def.name}: ${def.description} [${params}]`;
  }).join('\n');
}

export function buildTextToolPromptSection(): string {
  return [
    '',
    'TEXT TOOL PROTOCOL (this model does not support native tool calling):',
    'To use a tool, output one line per call:',
    'TOOL_CALL: {"id":"1","tool":"tool_name","args":{...}}',
    'Available tools:',
    formatTextToolDefinitions(),
  ].join('\n');
}
