import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { sanitizeEnv } from '../utils/env';
import { requireApproval, showDiffAndApprove } from '../utils/approval';

/** LLM-supplied command timeouts are untrusted input: default 30s, clamp to [1s, 300s]. */
export function clampCommandTimeout(value: unknown): number {
  const n = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(n)) return 30_000;
  return Math.min(Math.max(n, 1_000), 300_000);
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

export interface ToolCall {
  id: string;
  tool: string;
  args: Record<string, any>;
}

export interface ToolResult {
  id: string;
  tool: string;
  output: string;
  error?: string;
  elapsed?: number;
}

const SKIP_DIRS = new Set([
  'node_modules', '.pnpm', '.yarn', '.npm',
  '.git', '.svn', '.hg',
  'dist', 'build', 'out', '.next', '.nuxt', '.output',
  'target', 'bin', 'obj',
  '.venv', 'venv', 'env', '__pycache__', '.cache',
  '.pytest_cache', '.mypy_cache',
  'coverage', '.nyc_output',
  '.turbo', '.nx',
  '.vscode', '.idea',
]);
const MAX_FILE_SIZE = 500_000; // 500KB

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Secret-bearing paths the agent must never read (content is withheld entirely). `.env.example`/`.env.sample` stay readable. */
export function isSecretRelPath(relPosix: string): boolean {
  const segments = toPosix(relPosix).toLowerCase().split('/').filter(Boolean);
  const base = segments[segments.length - 1] || '';
  if (base === '.env.example' || base === '.env.sample') return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (segments.includes('.codethon')) return true;
  if (base === '.npmrc' || base === '.netrc' || base === '.git-credentials') return true;
  if (/^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.|$)/.test(base)) return true;
  if (/\.(pem|key|p12|pfx|keystore)$/.test(base)) return true;
  return /(secret|credential|token|private[-_]?key)/.test(base);
}

/** Paths whose writes always require approval, even outside --ask mode. */
export function isProtectedRelPath(relPosix: string): boolean {
  const segments = toPosix(relPosix).toLowerCase().split('/').filter(Boolean);
  const base = segments[segments.length - 1] || '';
  if (segments[0] === '.git') return true;
  if (toPosix(relPosix).toLowerCase().startsWith('.github/workflows/')) return true;
  if (['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', '.npmrc'].includes(base)) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  return false;
}

export const TOOL_DEFINITIONS: ToolDef[] = [
  {
    name: 'read_file',
    description: 'Read a file from the project. Returns content with line numbers.',
    parameters: {
      path: { type: 'string', description: 'Relative path from project root' },
      maxLines: { type: 'number', description: 'Max lines to read (default: 200)' },
    },
  },
  {
    name: 'write_file',
    description: 'Write content to a file. Creates directories if needed. OVERWRITES existing files.',
    parameters: {
      path: { type: 'string', description: 'Relative path from project root' },
      content: { type: 'string', description: 'Full file content to write' },
    },
  },
  {
    name: 'search_files',
    description: 'Search for files by glob pattern (e.g. "src/**/*.ts", "**/config.*").',
    parameters: {
      pattern: { type: 'string', description: 'Glob pattern to match' },
      maxResults: { type: 'number', description: 'Max results (default: 30)' },
    },
  },
  {
    name: 'grep_search',
    description: 'Search file contents for a regex pattern. Returns matching lines with file:line.',
    parameters: {
      pattern: { type: 'string', description: 'Regex pattern to search for' },
      include: { type: 'string', description: 'File glob filter (e.g. "*.ts", "*.json")' },
      maxResults: { type: 'number', description: 'Max matches (default: 30)' },
    },
  },
  {
    name: 'list_directory',
    description: 'List files and directories in a path. Shows structure up to 2 levels deep.',
    parameters: {
      path: { type: 'string', description: 'Relative path from project root' },
      depth: { type: 'number', description: 'How deep to traverse (1-3, default: 2)' },
    },
  },
  {
    name: 'web_search',
    description: 'Search the web for documentation, examples, or solutions. No API key needed — uses DuckDuckGo/Bing.',
    parameters: {
      query: { type: 'string', description: 'Search query' },
    },
  },
  {
    name: 'crawl_url',
    description: 'Fetch and extract the full content of a webpage. Returns title, headings, paragraphs, links. Use this to read documentation or analyze websites.',
    parameters: {
      url: { type: 'string', description: 'Full URL to crawl (e.g. https://example.com/page)' },
    },
  },
  {
    name: 'run_command',
    description: 'Execute a shell command in the project root. Allowed: npm, npx, node, git, pnpm, yarn, next, vite, tsc, eslint',
    parameters: {
      command: { type: 'string', description: 'Shell command to execute' },
      timeout: { type: 'number', description: 'Timeout in ms (default: 30000)' },
    },
  },
];

import { isAllowedBinary, BLOCKED_PATTERNS } from '../security/policy';
import type { ToolDefinition as ProviderToolDefinition } from '../llm/providers/index';

const REQUIRED_PARAMS: Record<string, string[]> = {
  read_file: ['path'],
  write_file: ['path', 'content'],
  search_files: ['pattern'],
  grep_search: ['pattern'],
  list_directory: ['path'],
  web_search: ['query'],
  crawl_url: ['url'],
  run_command: ['command'],
};

/** TOOL_DEFINITIONS shapes converted to proper JSON-Schema tool definitions for provider-native tool calling. */
export function toProviderToolDefinitions(): ProviderToolDefinition[] {
  return TOOL_DEFINITIONS.map(def => ({
    name: def.name,
    description: def.description,
    parameters: {
      type: 'object',
      properties: def.parameters,
      required: REQUIRED_PARAMS[def.name] ?? [],
    },
  }));
}

export class ToolExecutor {
  private projectRoot: string;
  private fileHistory: Map<string, string> = new Map();
  private askMode: boolean;
  private dryRun: boolean;

  constructor(projectRoot: string, askMode = false, dryRun = false) {
    this.projectRoot = path.resolve(projectRoot);
    this.askMode = askMode;
    this.dryRun = dryRun;
  }

  async execute(call: ToolCall): Promise<ToolResult> {
    try {
      switch (call.tool) {
        case 'read_file': return await this.readFile(call);
        case 'write_file': return await this.writeFile(call);
        case 'search_files': return await this.searchFiles(call);
        case 'grep_search': return await this.grepSearch(call);
        case 'list_directory': return await this.listDir(call);
        case 'run_command': return await this.runCommand(call);
        default:
          return { id: call.id, tool: call.tool, output: '', error: `Unknown tool: ${call.tool}` };
      }
    } catch (e: any) {
      return { id: call.id, tool: call.tool, output: '', error: e.message };
    }
  }

  getProjectRoot(): string { return this.projectRoot; }

  private stringArg(call: ToolCall, keys: string[], arrayKeys: string[] = []): string | null {
    const args = call.args || {};
    for (const key of keys) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }

    for (const key of arrayKeys) {
      const value = args[key];
      if (!Array.isArray(value)) continue;
      const found = value.find((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (found) return found.trim();
    }

    return null;
  }

  private numberArg(call: ToolCall, key: string, fallback: number): number {
    const value = call.args?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
      return Number(value);
    }
    return fallback;
  }

  private missingArg(call: ToolCall, arg: string, example: string): ToolResult {
    return {
      id: call.id,
      tool: call.tool,
      output: '',
      error: `${call.tool} needs a ${arg}. Example: ${example}`,
    };
  }

  private resolvePath(relativePath: string): string {
    const resolved = path.resolve(this.projectRoot, relativePath);
    const relative = path.relative(this.projectRoot, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`Path "${relativePath}" escapes project root`);
    }
    // Symlink-aware confinement: resolve the nearest existing ancestor and
    // re-check containment under the real project root, so a symlinked
    // directory/file inside the project cannot be used to escape it.
    let realRoot = this.projectRoot;
    try {
      realRoot = fs.realpathSync(this.projectRoot);
    } catch {
      return resolved;
    }
    const suffix: string[] = [];
    let ancestor = resolved;
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
    let realAncestor = ancestor;
    try {
      realAncestor = fs.realpathSync(ancestor);
    } catch {
      return resolved;
    }
    const realResolved = path.join(realAncestor, ...suffix);
    const realRelative = path.relative(realRoot, realResolved);
    if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      throw new Error(`Path "${relativePath}" escapes project root`);
    }
    return realResolved;
  }

  private relForPolicyCheck(filePath: string): string {
    let root = this.projectRoot;
    try {
      root = fs.realpathSync(this.projectRoot);
    } catch { /* fall back to lexical root */ }
    return toPosix(path.relative(root, filePath));
  }

  private async readFile(call: ToolCall): Promise<ToolResult> {
    const requestedPath = this.stringArg(call, ['path', 'file', 'filePath', 'filename', 'target'], ['paths', 'files']);
    if (!requestedPath) {
      return this.missingArg(call, 'file path', '{"path":"src/index.ts"}');
    }

    const filePath = this.resolvePath(requestedPath);
    if (isSecretRelPath(this.relForPolicyCheck(filePath))) {
      return {
        id: call.id,
        tool: call.tool,
        output: `Read denied: ${requestedPath} appears to be a secret-bearing file; its content is withheld.`,
        error: 'Access denied: secret-bearing files cannot be read by the agent',
      };
    }
    if (!fs.existsSync(filePath)) {
      return { id: call.id, tool: call.tool, output: '', error: `File not found: ${requestedPath}` };
    }
    const stat = fs.statSync(filePath);
    if (stat.size > MAX_FILE_SIZE) {
      return { id: call.id, tool: call.tool, output: '', error: `File too large (${(stat.size / 1024).toFixed(0)}KB > 500KB limit)` };
    }
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');
    const maxLines = this.numberArg(call, 'maxLines', 200);
    const truncated = lines.length > maxLines;
    const display = lines.slice(0, maxLines).map((l, i) => `${(i + 1).toString().padStart(4, ' ')}| ${l}`).join('\n');
    const note = truncated ? `\n... (${lines.length - maxLines} more lines, file has ${lines.length} total)` : '';
    return { id: call.id, tool: call.tool, output: `${requestedPath} (${lines.length} lines)\n${display}${note}` };
  }

  private async writeFile(call: ToolCall): Promise<ToolResult> {
    const requestedPath = this.stringArg(call, ['path', 'file', 'filePath', 'filename', 'target'], ['paths', 'files']);
    if (!requestedPath) {
      return this.missingArg(call, 'target file path', '{"path":"src/index.ts","content":"..."}');
    }
    if (typeof call.args?.content !== 'string') {
      return this.missingArg(call, 'file content string', '{"path":"src/index.ts","content":"..."}');
    }

    const filePath = this.resolvePath(requestedPath);
    const dir = path.dirname(filePath);

    if (this.dryRun) {
      const existing = fs.existsSync(filePath) ? ' (overwrite)' : '';
      return { id: call.id, tool: call.tool, output: `[DRY RUN] Would write ${requestedPath} (${call.args.content.length} bytes)${existing}` };
    }

    const protectedPath = isProtectedRelPath(this.relForPolicyCheck(filePath));
    if (protectedPath || this.askMode) {
      const approved = await showDiffAndApprove(filePath, call.args.content);
      if (!approved) {
        return {
          id: call.id,
          tool: call.tool,
          output: '',
          error: protectedPath
            ? 'Write rejected: protected path requires approval'
            : 'Write rejected by user (--ask mode)',
        };
      }
    }

    const isEnvFile = path.basename(filePath) === '.env';
    if (isEnvFile) {
      const hasPlaceholder = /your[_-]?(api|key|secret|token)[_-]?here/i.test(call.args.content || '') || call.args.content?.includes('your_nvidia_api_key_here');
      if (hasPlaceholder) {
        return { id: call.id, tool: call.tool, output: `Skipped .env (contains placeholder values — keys are already in environment)`, error: 'REJECTED: .env with placeholder keys. The environment is already configured.' };
      }
    }

    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // Back up existing file for undo
    if (fs.existsSync(filePath)) {
      this.fileHistory.set(filePath, fs.readFileSync(filePath, 'utf-8'));
    }
    fs.writeFileSync(filePath, call.args.content, 'utf-8');
    return { id: call.id, tool: call.tool, output: `Wrote ${requestedPath} (${call.args.content.length} bytes)` };
  }

  private async searchFiles(call: ToolCall): Promise<ToolResult> {
    const pattern = this.stringArg(call, ['pattern', 'glob', 'query']);
    if (!pattern) {
      return this.missingArg(call, 'file search pattern', '{"pattern":"src/**/*.ts"}');
    }
    const maxResults = this.numberArg(call, 'maxResults', 30);
    const files: string[] = [];
    const maxDepth = 5;

    const walk = (dir: string, depth: number): void => {
      if (depth > maxDepth || files.length >= maxResults) return;
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const e of entries) {
          if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
          const full = path.join(dir, e.name);
          const rel = path.relative(this.projectRoot, full).replace(/\\/g, '/');
          if (e.isDirectory()) {
            walk(full, depth + 1);
          } else {
            // Simple glob matching: support *, **, ?
            if (this.globMatch(rel, pattern)) {
              files.push(rel);
              if (files.length >= maxResults) return;
            }
          }
        }
      } catch { /* skip */ }
    };

    walk(this.projectRoot, 0);
    const note = files.length >= maxResults ? `\n... (truncated at ${maxResults})` : '';
    return { id: call.id, tool: call.tool, output: `Found ${files.length} files:\n${files.join('\n')}${note}` };
  }

  private globMatch(filePath: string, pattern: string): boolean {
    // Simple glob: convert **/*.ts patterns to regex
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '___DOUBLESTAR___')
      .replace(/\*/g, '[^/]*')
      .replace(/___DOUBLESTAR___/g, '.*')
      .replace(/\?/g, '.');
    try {
      return new RegExp(`^${escaped}$`).test(filePath);
    } catch {
      return filePath.includes(pattern.replace(/\*/g, ''));
    }
  }

  private async grepSearch(call: ToolCall): Promise<ToolResult> {
    const pattern = this.stringArg(call, ['pattern', 'query', 'text']);
    if (!pattern) {
      return this.missingArg(call, 'search pattern', '{"pattern":"TODO","include":"*.ts"}');
    }
    const maxResults = this.numberArg(call, 'maxResults', 30);
    const include = this.stringArg(call, ['include', 'glob', 'files']) || '*';

    // Try ripgrep first
    let results = '';
    try {
      const rgResult = spawnSync('rg', [
        '-n', pattern,
        '--glob', include,
        '--glob', '!node_modules',
        '--glob', '!.git',
        '--glob', '!.next',
        '--glob', '!dist',
        '--glob', '!.env',
        '--glob', '!.env.*',
        '--glob', '!**/*.pem',
        '--glob', '!**/*.key',
        '-m', '5',
      ], {
        cwd: this.projectRoot,
        encoding: 'utf-8',
        maxBuffer: 1024 * 1024,
        timeout: 10000,
        shell: false,
        env: sanitizeEnv(),
      });
      results = rgResult.stdout ?? '';
      if (rgResult.error) throw rgResult.error;
    } catch {
      // Fallback: manual grep using Node.js
      const matches: string[] = [];
      const walkDir = (dir: string): void => {
        if (matches.length >= maxResults) return;
        try {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const e of entries) {
            if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
            const full = path.join(dir, e.name);
            const rel = path.relative(this.projectRoot, full).replace(/\\/g, '/');
            if (e.isDirectory()) {
              walkDir(full);
            } else if (this.globMatch(rel, include)) {
              try {
                const content = fs.readFileSync(full, 'utf-8');
                const lines = content.split('\n');
                for (let i = 0; i < lines.length; i++) {
                  try {
                    if (new RegExp(pattern, 'i').test(lines[i])) {
                      matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 120)}`);
                      if (matches.length >= maxResults) break;
                    }
                  } catch { /* bad regex */ }
                }
              } catch { /* can't read */ }
            }
          }
        } catch { /* skip */ }
      };
      walkDir(this.projectRoot);
      results = matches.join('\n');
    }

    const lines = results.split('\n').filter(Boolean);
    const limited = lines.slice(0, maxResults);
    const note = lines.length > maxResults ? `\n... and ${lines.length - maxResults} more matches` : '';
    return { id: call.id, tool: call.tool, output: `${lines.length} matches:\n${limited.join('\n')}${note}` };
  }

  private async listDir(call: ToolCall): Promise<ToolResult> {
    const requestedPath = this.stringArg(call, ['path', 'dir', 'directory', 'target'], ['paths']) || '.';
    const dirPath = this.resolvePath(requestedPath);
    if (!fs.existsSync(dirPath)) {
      return { id: call.id, tool: call.tool, output: '', error: `Directory not found: ${requestedPath}` };
    }
    const depth = Math.min(this.numberArg(call, 'depth', 2), 3);
    const lines: string[] = [];
    function walk(dir: string, prefix = ''): void {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch { return; }
      entries = entries.filter(e => !e.name.startsWith('.') && !SKIP_DIRS.has(e.name));
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const isLast = i === entries.length - 1;
        const conn = isLast ? '\u2514\u2500\u2500 ' : '\u251C\u2500\u2500 ';
        lines.push(`${prefix}${conn}${e.name}${e.isDirectory() ? '/' : ''}`);
        if (e.isDirectory() && prefix.length / 4 < depth) {
          walk(path.join(dir, e.name), prefix + (isLast ? '    ' : '\u2502   '));
        }
      }
    }
    walk(dirPath);
    return { id: call.id, tool: call.tool, output: lines.join('\n') };
  }

  private async runCommand(call: ToolCall): Promise<ToolResult> {
    const cmd = this.stringArg(call, ['command', 'cmd']);
    if (!cmd) {
      return this.missingArg(call, 'command string', '{"command":"npm run build"}');
    }
    const parts = cmd.split(/\s+/);
    const first = parts[0];
    if (!isAllowedBinary(first)) {
      return { id: call.id, tool: call.tool, output: '', error: `Command "${first}" is not allowed` };
    }
    for (const re of BLOCKED_PATTERNS) {
      if (re.test(cmd)) {
        return { id: call.id, tool: call.tool, output: '', error: 'Command matches blocked pattern' };
      }
    }
    const timeout = clampCommandTimeout(call.args.timeout);

    if (this.dryRun) {
      return { id: call.id, tool: call.tool, output: `[DRY RUN] Would run: ${cmd} (timeout: ${timeout}ms)` };
    }

    if (this.askMode) {
      const approved = await requireApproval({
        type: 'command',
        description: cmd.slice(0, 120),
        details: `Directory: ${this.projectRoot}\nTimeout: ${timeout}ms`,
        risk: cmd.startsWith('rm ') || cmd.startsWith('sudo ') ? 'high' : 'medium',
      });
      if (!approved) {
        return { id: call.id, tool: call.tool, output: '', error: 'Command rejected by user (--ask mode)' };
      }
    }

    const isWin = process.platform === 'win32';
    const winCmdWrappers = new Set(['npm', 'npx', 'pnpm', 'yarn', 'next', 'vite', 'tsc', 'eslint', 'prettier', 'gh', 'code', 'docker', 'docker-compose']);
    const needsShell = isWin && winCmdWrappers.has(first);
    const spawnBin = needsShell ? `${first}.cmd` : first;
    const args = parts.slice(1);

    try {
      const result = spawnSync(spawnBin, args, {
        cwd: this.projectRoot,
        timeout,
        encoding: 'utf-8',
        maxBuffer: 1024 * 1024,
        shell: needsShell,
        env: sanitizeEnv(),
      });

      if (result.error) throw result.error;
      if (result.status !== 0) {
        const stderr = result.stderr?.trim() || result.stdout?.trim() || '';
        return { id: call.id, tool: call.tool, output: stderr, error: `Exit code: ${result.status}` };
      }
      return { id: call.id, tool: call.tool, output: result.stdout?.trim() || '(no output)' };
    } catch (e: any) {
      return { id: call.id, tool: call.tool, output: e.message, error: `Exit code: ${e.status || 1}` };
    }
  }

  async undoLastWrite(): Promise<string[]> {
    const undone: string[] = [];
    for (const [filePath, content] of this.fileHistory) {
      if (content !== undefined) {
        fs.writeFileSync(filePath, content, 'utf-8');
        undone.push(filePath);
      }
    }
    this.fileHistory.clear();
    return undone;
  }
}

export function formatToolCallForPrompt(): string {
  return TOOL_DEFINITIONS.map(t => {
    const params = Object.entries(t.parameters).map(([k, v]: [string, any]) =>
      `  ${k}: ${v.description}${v.type === 'number' ? ' (number)' : ''}`
    ).join('\n');
    return `## ${t.name}\n${t.description}\nParameters:\n${params}`;
  }).join('\n\n');
}
