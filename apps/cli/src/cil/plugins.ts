import type { ToolCall, ToolResult } from './tools';
import { loadLayeredConfig } from '../utils/layered-config';
import path from 'path';

/** A plugin contributes tools and/or lifecycle hooks to ToolExecutor.      */
export interface Plugin {
  name: string;
  version?: string;
  enabled?: boolean;
  /** Tools provided by this plugin, keyed by tool name. A plugin tool with
   *  the same name as a built-in takes precedence over the built-in.       */
  tools?: Record<string, (call: ToolCall) => Promise<ToolResult>>;
  hooks?: PluginHooks;
  onLoad?: () => void | Promise<void>;
}

export interface PluginHooks {
  /** Return `{ skip: true, result }` to short-circuit execution entirely;
   *  `{ skip: false }` or `undefined` to proceed to normal dispatch.     */
  beforeToolExecute?: (call: ToolCall) => { skip: true; result: ToolResult } | { skip: false } | undefined;
  afterToolExecute?: (call: ToolCall, result: ToolResult) => Promise<ToolResult>;
}

export interface PluginConfigEntry {
  name: string;
  path: string; // module path, resolved relative to baseDir
  enabled?: boolean;
}

function isPluginConfigEntry(v: unknown): v is PluginConfigEntry {
  return (
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    typeof (v as PluginConfigEntry).name === 'string' &&
    typeof (v as PluginConfigEntry).path === 'string'
  );
}

/** Load + instantiate plugins from config entries. Each module's default
 *  export must be a `Plugin` (or a factory returning one). Bad modules are
 *  skipped with a warning — one broken plugin never breaks the CLI.       */
export async function loadPlugins(entries: unknown[], baseDir: string): Promise<Plugin[]> {
  const plugins: Plugin[] = [];
  for (const entry of entries) {
    if (!isPluginConfigEntry(entry)) continue;
    if (entry.enabled === false) continue;
    let mod: { default?: Plugin };
    try {
      const resolved = path.isAbsolute(entry.path) ? entry.path : path.resolve(baseDir, entry.path);
      mod = (await import(resolved)) as { default?: Plugin };
    } catch (e) {
      console.error(
        `[codethon] plugin "${entry.name}": failed to load "${entry.path}": ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      continue;
    }
    const plugin = (mod.default ?? mod) as Plugin | undefined;
    if (!plugin || typeof plugin !== 'object') continue;
    if (plugin.onLoad) {
      try {
        await plugin.onLoad();
      } catch {
        // onLoad failures don't break loading.
      }
    }
    plugins.push(plugin);
  }
  return plugins;
}

/** Load every plugin declared in the layered `codethon.jsonc` for `projectRoot`
 *  (`plugins` section). Paths resolve relative to `projectRoot`. Safe to call
 *  repeatedly; results are not cached so config changes are picked up.      */
export async function loadProjectPlugins(projectRoot: string): Promise<Plugin[]> {
  const { config } = loadLayeredConfig({ cwd: projectRoot });
  const entries = config?.plugins;
  if (!Array.isArray(entries) || entries.length === 0) return [];
  return loadPlugins(entries, projectRoot);
}
