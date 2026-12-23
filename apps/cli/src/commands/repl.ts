import readline from 'readline';
import chalk from 'chalk';
import { cursorTo, moveCursor, clearScreenDown } from 'readline';
import { StateManager } from '../cil/state-manager';
import { getLLMConfig } from '../utils/config';
import { logger } from '../utils';
import { naturalLanguageCommand } from './nl';
import { rgbToHex, theme, themedStyle, themeDisplayName } from '../ui/theme';
import { buildPromptLayout, padByDisplayWidth, stripAnsi, truncateText } from '../ui/terminal-text';
import { buildSuggestedActions } from '../utils/experience';
import { resolveUserCommandInvocation } from './markdown-commands';
import { discoverSkills, resolveSkillInvocation } from '../skills/skills';
import {
  discoverAgentPresets,
  nextAgentName,
  parseAgentMention,
  parseModelRef,
  type AgentPreset,
} from '../agents/agent-presets';
import {
  actionForKeypress,
  formatChordDisplay,
  loadConfiguredKeybinds,
  parseChord,
  primaryChord,
  type KeybindAction,
  type ResolvedKeybinds,
} from './repl-keybinds';
import { getProviderDisplayName } from '../utils/provider-catalog';
import { createClient } from '../client';
import { serviceStartCommand, serviceStatusCommand, isServiceDisabled } from './service';
import {
  AI_COMMAND_NAMES,
  findCommandSuggestions,
  findSubmitSuggestions,
  formatSlashUsage,
  getCommandByName,
  UNIQUE_COMMANDS,
  type CommandEntry,
} from '../utils/command-registry';
import { lazy } from '../utils/lazy';

type CommandsModule = typeof import('./index');

// Lazy command loading (startup performance): handlers are imported only
// when a command actually runs, so opening the REPL stays cheap.
const loadCommands = lazy(() => import('./index'));
// Loaded only when a history compaction actually runs (startup perf).
const lazyCommands = new Proxy({} as CommandsModule, {
  get:
    (_target, prop: string) =>
    (...args: unknown[]) =>
      loadCommands().then((mod) => (mod as unknown as Record<string, (...a: unknown[]) => unknown>)[prop](...args)),
});
const {
  initCommand,
  modelCommand,
  planCommand,
  roadmapCommand,
  architectCommand,
  scaffoldCommand,
  debugCommand,
  emergencyCommand,
  deployCommand,
  readmeCommand,
  launchCommand,
  startupCommand,
  learnCommand,
  statusCommand,
  reviewCommand,
  clearCommand,
  diffCommand,
  analyticsCommand,
  analyzeCommand,
  buildCommand,
  autofixCommand,
  runCommand,
  executeCommand,
  doctorCommand,
  explainCommand,
  summarizeCommand,
  recoverCommand,
  gitCommand,
  testGenCommand,
  profileCommand,
  checkpointCommand,
  undoCommand,
  redoCommand,
  inspectCommand,
  replayCommand,
  graphCommand,
  memoryCommand,
  onboardCommand,
  authAddCommand,
  authListCommand,
  authTestCommand,
  authSwitchCommand,
  authRemoveCommand,
  authLogoutCommand,
  sessionsCommand,
  approvalsCommand,
} = lazyCommands;
import { showCategorizedReplHelp } from '../utils/help';
import { PromptCancelledError, promptConfirm, promptLine, resetSimplePromptSession } from '../utils/prompt';

import {
  PasteAccumulator,
  createEditorState,
  deleteForward,
  deleteWordBack,
  deleteWordForward,
  end,
  home,
  insertText,
  killToStart,
  moveCursor as moveEditorCursor,
  replaceEditorText,
  resetEditor,
  wordLeft,
  wordRight,
  backspace,
} from './repl-editor';
import { createReplHistoryStore, type ReplHistoryStore } from '../utils/repl-history';

type ReplTraceKind = 'system' | 'command' | 'success' | 'warning' | 'error';

const SLASH_COMMANDS = UNIQUE_COMMANDS.map((entry) => ({
  cmd: `/${entry.name}`,
  usage: formatSlashUsage(entry),
  desc: entry.description,
}));

const CMD_HANDLERS: Record<string, (...a: any[]) => any> = {
  '/init': initCommand,
  '/model': modelCommand,
  '/roadmap': roadmapCommand,
  '/plan': planCommand,
  '/architect': architectCommand,
  '/scaffold': scaffoldCommand,
  '/build': buildCommand,
  '/debug': debugCommand,
  '/analyze': analyzeCommand,
  '/review': reviewCommand,
  '/run': runCommand,
  '/diff': diffCommand,
  '/deploy': deployCommand,
  '/launch': launchCommand,
  '/startup': startupCommand,
  '/learn': learnCommand,
  '/readme': readmeCommand,
  '/emergency': emergencyCommand,
  '/doctor': doctorCommand,
  '/summarize': summarizeCommand,
  '/recover': recoverCommand,
  '/autofix': autofixCommand,
  '/status': statusCommand,
  '/memory': memoryCommand,
  '/analytics': analyticsCommand,
  '/graph': graphCommand,
  '/git': gitCommand,
  '/test': testGenCommand,
  '/profile': profileCommand,
  '/checkpoint': checkpointCommand,
  '/undo': undoCommand,
  '/redo': redoCommand,
  '/sessions': sessionsCommand,
  '/approvals': approvalsCommand,
  '/inspect': inspectCommand,
  '/replay': replayCommand,
  '/auto': executeCommand,
  '/onboard': onboardCommand,
};

const CT_HANDLERS: Record<string, { fn: (...a: any[]) => any; needsArg: boolean }> = {
  init: { fn: initCommand, needsArg: false },
  model: { fn: modelCommand, needsArg: false },
  roadmap: { fn: roadmapCommand, needsArg: false },
  plan: { fn: planCommand, needsArg: false },
  architect: { fn: architectCommand, needsArg: false },
  scaffold: { fn: scaffoldCommand, needsArg: false },
  build: { fn: buildCommand, needsArg: false },
  debug: { fn: debugCommand, needsArg: false },
  analyze: { fn: analyzeCommand, needsArg: false },
  review: { fn: reviewCommand, needsArg: false },
  diff: { fn: diffCommand, needsArg: false },
  run: { fn: runCommand, needsArg: false },
  deploy: { fn: deployCommand, needsArg: false },
  launch: { fn: launchCommand, needsArg: false },
  startup: { fn: startupCommand, needsArg: false },
  learn: { fn: learnCommand, needsArg: false },
  readme: { fn: readmeCommand, needsArg: false },
  emergency: { fn: emergencyCommand, needsArg: false },
  doctor: { fn: doctorCommand, needsArg: false },
  summarize: { fn: summarizeCommand, needsArg: false },
  recover: { fn: recoverCommand, needsArg: false },
  autofix: { fn: autofixCommand, needsArg: false },
  status: { fn: statusCommand, needsArg: false },
  execute: { fn: executeCommand, needsArg: true },
  auto: { fn: executeCommand, needsArg: true },
  explain: { fn: explainCommand, needsArg: true },
  git: { fn: gitCommand, needsArg: false },
  test: { fn: testGenCommand, needsArg: false },
  profile: { fn: profileCommand, needsArg: false },
  checkpoint: { fn: checkpointCommand, needsArg: false },
  undo: { fn: undoCommand, needsArg: false },
  redo: { fn: redoCommand, needsArg: false },
  sessions: { fn: sessionsCommand, needsArg: false },
  approvals: { fn: approvalsCommand, needsArg: false },
  inspect: { fn: inspectCommand, needsArg: false },
  replay: { fn: replayCommand, needsArg: false },
  memory: { fn: memoryCommand, needsArg: false },
  analytics: { fn: analyticsCommand, needsArg: false },
  graph: { fn: graphCommand, needsArg: false },
  onboard: { fn: onboardCommand, needsArg: false },
  auth: { fn: authListCommand, needsArg: false },
};

const ALL_CMDS = SLASH_COMMANDS.map((c) => c.cmd);
const AI_REPL_COMMANDS = new Set(Array.from(AI_COMMAND_NAMES).map((name) => `/${name}`));

const MAX_VISIBLE = 10;
const DEFAULT_PALETTE_ORDER = [
  'execute',
  'inspect',
  'replay',
  'graph',
  'memory',
  'analytics',
  'explain',
  'checkpoint',
  'architect',
  'emergency',
  'summarize',
  'scaffold',
  'roadmap',
  'analyze',
  'autofix',
];
const PALETTE_DESCRIPTIONS: Record<string, string> = {
  execute: 'Autonomous execution agent',
  explain: 'Explain a file',
  checkpoint: 'Recovery points (save, list, restore)',
  undo: 'Undo last agent iteration',
  redo: 'Redo last undone iteration',
  inspect: 'Inspect execution journal',
  sessions: 'Session dashboard',
  replay: 'Replay event timeline',
  graph: 'Repository graph view',
  memory: 'Memory explorer',
  analytics: 'Execution analytics',
  architect: 'Design architecture',
  emergency: 'Emergency recovery mode',
  summarize: 'Generate project summary',
  scaffold: 'Scaffold project files',
  roadmap: 'Generate project roadmap',
  analyze: 'Deep codebase analysis',
  autofix: 'Auto-fix build errors',
};

function padStyled(value: string, width: number): string {
  return padByDisplayWidth(value, width);
}

function boxWidth(max = 118): number {
  return Math.max(66, Math.min(max, (process.stdout.columns || 92) - 4));
}

function traceIcon(kind: ReplTraceKind): string {
  if (kind === 'success') return chalk.hex(OLED.green)('◆');
  if (kind === 'error') return chalk.hex(OLED.red)('!');
  if (kind === 'warning') return chalk.hex(OLED.yellow)('▲');
  if (kind === 'command') return chalk.hex(OLED.cyan)('>');
  return chalk.hex(OLED.accent)('*');
}

function pushTrace(kind: ReplTraceKind, message: string): void {
  replTrace.push({
    at: new Date().toLocaleTimeString([], { hour12: false }),
    kind,
    message: truncateText(message.replace(/\s+/g, ' ').trim(), 160),
  });
  if (replTrace.length > 10) replTrace = replTrace.slice(-10);
}

function statusPill(label: string, kind: 'ready' | 'warn' | 'idle' | 'hot' = 'idle'): string {
  const color = kind === 'ready' ? OLED.green : kind === 'warn' ? OLED.yellow : kind === 'hot' ? OLED.cyan : OLED.dim;
  return chalk.hex(color).bold(` ${label} `);
}

const editor = createEditorState();
const pasteAccumulator = new PasteAccumulator();
import fs from 'fs';
import path from 'path';
import { createReverseSearchState, searchBackward } from './repl-history-search';
import { completePath, type PathEntry } from './repl-path-completion';

let reverseSearchState = createReverseSearchState();
/** Text being edited when Ctrl+R was pressed, restored on cancel. */
let reverseSearchDraft = '';

let historyStore: ReplHistoryStore = createReplHistoryStore();
let prevCursorRow = 0;
let history: string[] = [];
let historyIdx = 0;
let resizeTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Debounced resize re-render (#100): clears only the input box area and
 * re-renders it at the new width. Never ESC c and never a banner
 * reprint — already-printed scrollback is preserved across resizes.
 * (Ctrl+L remains the deliberate full-clear-and-banner path.)
 */
export function scheduleResizeRender(): void {
  if (commandInFlight) return;
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    resizeTimer = null;
    clearRenderArea();
    prevCursorRow = 0;
    renderInput();
  }, 100);
}
let askMode = false;
let dryRunMode = false;
let suggestions: { cmd: string; desc: string; insert?: string }[] = [];
let selectedSuggestion = -1;
let scrollOffset = 0;
let commandInFlight = false;
let suppressNextEmptySubmit = false;
let suppressNextContextLine = false;
let resizeHandlerBound = false;
let keypressEventsBound = false;
/** Active REPL keybinds (#164), resolved from layered config at replCommand start. */
let activeKeybinds: ResolvedKeybinds | undefined;

/** Load + install keybinds from layered config for `cwd` (startup hook). */
export function configureReplKeybinds(cwd: string = process.cwd()): ResolvedKeybinds {
  activeKeybinds = loadConfiguredKeybinds(cwd);
  return activeKeybinds;
}

/** Test seam (mirrors scheduleResizeRender): install pre-resolved keybinds. */
export function setReplKeybinds(resolved: ResolvedKeybinds | undefined): void {
  activeKeybinds = resolved;
}

/** Display label for an action's primary chord, honoring remaps; defaults when unconfigured/unbound. */
function bindLabel(action: KeybindAction, fallbackDescriptor: string): string {
  const chord = (activeKeybinds ? primaryChord(activeKeybinds, action) : undefined) ?? parseChord(fallbackDescriptor);
  return chord ? formatChordDisplay(chord) : fallbackDescriptor;
}
let replTrace: Array<{ at: string; kind: ReplTraceKind; message: string }> = [];
let lastDispatchSuccess: boolean | null = null;

/** Invoke a command handler and remember its reported success for the trace. */
async function invokeHandler(fn: (...args: any[]) => Promise<any>, args: any[]): Promise<void> {
  try {
    const result = await fn(...args);
    if (result && typeof result.success === 'boolean') lastDispatchSuccess = result.success;
  } catch (e) {
    lastDispatchSuccess = false;
    throw e;
  }
}
import {
  compactReplHistoryIfNeeded,
  historyFromSession,
  openReplSession,
  parseForkSpec,
  recordReplTurn,
  type OpenReplSession,
  type ReplSessionOptions,
} from './repl-session';

// Re-exported so existing consumers (tests, the commands barrel) keep
// importing these from repl.ts.
export { compactReplHistoryIfNeeded, historyFromSession, openReplSession, parseForkSpec, recordReplTurn };
export type { OpenReplSession, ReplSessionOptions };

let replSessionState: OpenReplSession | null = null;

/** Active REPL agent (#198): null = default build behavior; Tab on empty input cycles. */
let activeAgentName: string | null = null;

function agentCycleNames(): string[] {
  const discovered = [...discoverAgentPresets({ cwd: process.cwd() }).keys()];
  return ['build', 'plan', ...discovered.filter((n) => n !== 'build' && n !== 'plan').sort()];
}

function activeAgentPreset(): AgentPreset | undefined {
  return activeAgentName ? discoverAgentPresets({ cwd: process.cwd() }).get(activeAgentName) : undefined;
}

function cycleActiveAgent(): void {
  activeAgentName = nextAgentName(agentCycleNames(), activeAgentName);
  renderInput();
}

function handleAgentCommand(args: string[]): void {
  const presets = discoverAgentPresets({ cwd: process.cwd() });
  const names = agentCycleNames();
  const target = args[0]?.trim();
  if (!target || target === 'list') {
    for (const name of names) {
      const preset = presets.get(name);
      const marker = name === activeAgentName ? '*' : ' ';
      const suffix = `${preset?.readonly ? ' (read-only)' : ''}${preset?.description ? ` — ${preset.description}` : ''}`;
      logger.info(`${marker} ${name}${suffix}`);
    }
    if (!activeAgentName) logger.info('No active agent override (default: build). Set one with /agent <name>.');
    return;
  }
  if (target === 'cycle') {
    cycleActiveAgent();
    return;
  }
  const preset = presets.get(target);
  if (!preset) {
    logger.warn(`Unknown agent "${target}". Available: ${names.join(', ')}`);
    return;
  }
  activeAgentName = target;
  logger.info(`Agent: ${target}${preset.readonly ? ' (read-only plan mode)' : ''}`);
  renderInput();
}

function markReplSessionCompleted(): void {
  if (replSessionState?.sessionId) {
    try {
      replSessionState.store.updateMeta(replSessionState.sessionId, { status: 'completed' });
    } catch {
      /* best effort */
    }
  }
}

async function runReplNlTurn(text: string) {
  if (!replSessionState) replSessionState = openReplSession();
  await compactReplHistoryIfNeeded(replSessionState);
  const result = await naturalLanguageCommand(text, { history: replSessionState.history });
  const response = (result as { data?: { response?: unknown } | null }).data?.response;
  if (result.success && typeof response === 'string' && response) {
    recordReplTurn(replSessionState, text, response);
  }
  return result;
}

let lastSuggestionInput = '';

const promptStr = `${themedStyle('accent').bold('CodeThon')} ${themedStyle('textDim')('>')} `;
// Palette-derived hexes (#163): getters resolve the active Theme
// palette per access, so chalk.hex(OLED.x) sites follow theme swaps.
const OLED = {
  get bg() {
    return rgbToHex(theme.colors.background);
  },
  get panel() {
    return rgbToHex(theme.colors.background);
  },
  get border() {
    return rgbToHex(theme.colors.border);
  },
  get borderHot() {
    return rgbToHex(theme.colors.primary);
  },
  get accent() {
    return rgbToHex(theme.colors.accent);
  },
  get cyan() {
    return rgbToHex(theme.colors.primary);
  },
  get green() {
    return rgbToHex(theme.colors.success);
  },
  get yellow() {
    return rgbToHex(theme.colors.warning);
  },
  get red() {
    return rgbToHex(theme.colors.error);
  },
  get dim() {
    return rgbToHex(theme.colors.textDim);
  },
  get text() {
    return rgbToHex(theme.colors.text);
  },
  get white() {
    return rgbToHex(theme.colors.textBright);
  },
};

// ── Live execution status functions removed — server-based execution (#326) replaces spinners ──
function fuzzyScore(input: string, target: string): number {
  const a = input.toLowerCase();
  const b = target.toLowerCase();
  if (b.startsWith(a)) return 1000 + b.length;
  if (b.includes(a)) return 500 - b.indexOf(a);
  let score = 0,
    ti = 0;
  for (let ai = 0; ai < a.length && ti < b.length; ai++) {
    while (ti < b.length && b[ti] !== a[ai]) ti++;
    if (ti < b.length) {
      score += 10;
      ti++;
    }
  }
  return score > 0 ? score : 0;
}

function showCommandSuggestions(query: string, slash = true): void {
  suppressNextContextLine = true;
  const isDefaultPalette = slash && (!query.trim() || query.trim() === '/');
  const allMatches = isDefaultPalette
    ? DEFAULT_PALETTE_ORDER.map((name) => getCommandByName(name)).filter((entry): entry is CommandEntry =>
        Boolean(entry),
      )
    : findCommandSuggestions(query);
  const matches = allMatches.slice(0, MAX_VISIBLE);
  if (matches.length === 0) {
    logger.warn(`No commands match ${query}. Try /help.`);
    return;
  }

  const commandText = (entry: CommandEntry) => (slash ? formatSlashUsage(entry) : entry.usage);
  const terminalWidth = process.stdout.columns || 80;
  const boxWidth = Math.max(52, terminalWidth - 4);
  const innerWidth = boxWidth - 4;
  const commandWidth = Math.max(20, Math.min(32, Math.floor(innerWidth * 0.34)));
  const descWidth = Math.max(10, innerWidth - commandWidth - 3);

  console.log('');
  console.log(
    `  ${chalk.hex('#899691')('┌')}${chalk.hex('#899691')('─'.repeat(boxWidth - 2))}${chalk.hex('#899691')('┐')}`,
  );

  for (let index = 0; index < matches.length; index++) {
    const entry = matches[index];
    const selected = index === 0;
    const marker = selected ? chalk.hex('#74d7ff')('>') : ' ';
    const rawCommand = truncateText(commandText(entry), commandWidth);
    const command = rawCommand.padEnd(commandWidth);
    const rawDesc = truncateText(PALETTE_DESCRIPTIONS[entry.name] || entry.description, descWidth);
    const desc = rawDesc.padEnd(descWidth);
    const commandStyled = selected ? chalk.hex('#f7fff9')(command) : chalk.hex('#74d7ff')(command);
    const descStyled = selected ? chalk.hex('#f7fff9')(desc) : chalk.hex('#899691')(desc);
    console.log(`  ${chalk.hex('#899691')('│')} ${marker} ${commandStyled} ${descStyled} ${chalk.hex('#899691')('│')}`);
  }

  console.log(
    `  ${chalk.hex('#899691')('└')}${chalk.hex('#899691')('─'.repeat(boxWidth - 2))}${chalk.hex('#899691')('┘')}`,
  );
  if (matches.length === MAX_VISIBLE) {
    console.log(`  ${chalk.hex('#899691')('Type more letters to narrow results, or /help for categories.')}`);
  }
  console.log('');
}

function computeSuggestions(): void {
  if (editor.text === lastSuggestionInput && suggestions.length > 0) {
    if (selectedSuggestion < scrollOffset) scrollOffset = selectedSuggestion;
    if (selectedSuggestion >= scrollOffset + MAX_VISIBLE) scrollOffset = selectedSuggestion - MAX_VISIBLE + 1;
    if (scrollOffset < 0) scrollOffset = 0;
    if (scrollOffset > Math.max(0, suggestions.length - MAX_VISIBLE))
      scrollOffset = Math.max(0, suggestions.length - MAX_VISIBLE);
    return;
  }

  const words = editor.text.split(/\s+/);
  const lastWord = words[words.length - 1] || '';

  if (editor.text.startsWith('/')) {
    if (words.length === 1 && lastWord === '/') {
      const ordered = [...DEFAULT_PALETTE_ORDER, ...UNIQUE_COMMANDS.map((entry) => entry.name)];
      suggestions = Array.from(new Set(ordered))
        .map((name) => getCommandByName(name))
        .filter((entry): entry is CommandEntry => Boolean(entry))
        .map((entry) => ({
          cmd: formatSlashUsage(entry),
          insert: `/${entry.name}`,
          desc: PALETTE_DESCRIPTIONS[entry.name] || entry.description,
          score: 1000,
        }));
    } else {
      const scored = ALL_CMDS.map((cmd) => {
        const entry = SLASH_COMMANDS.find((s) => s.cmd === cmd)!;
        if (words.length === 1) return { cmd, desc: entry.desc, score: fuzzyScore(lastWord, cmd) };
        if (words.length > 1 && cmd.startsWith(lastWord)) return { cmd, desc: entry.desc, score: 1 };
        return { cmd, desc: entry.desc, score: 0 };
      })
        .filter((s) => s.score > 0)
        .sort((a, b) => b.score - a.score);
      suggestions = scored;
    }
    if (suggestions.length > 0 && selectedSuggestion < 0) selectedSuggestion = 0;
    if (selectedSuggestion >= suggestions.length) selectedSuggestion = suggestions.length - 1;
  } else {
    suggestions = [];
    selectedSuggestion = -1;
  }

  if (selectedSuggestion < scrollOffset) scrollOffset = selectedSuggestion;
  if (selectedSuggestion >= scrollOffset + MAX_VISIBLE) scrollOffset = selectedSuggestion - MAX_VISIBLE + 1;
  if (scrollOffset < 0) scrollOffset = 0;
  if (scrollOffset > Math.max(0, suggestions.length - MAX_VISIBLE))
    scrollOffset = Math.max(0, suggestions.length - MAX_VISIBLE);
  lastSuggestionInput = editor.text;
}

// ── Rendering ───────────────────────────────────────────────────
function contextBanner(): void {
  const state = new StateManager();
  const project = state.getProject();
  const llm = getLLMConfig();
  const providerReady = Boolean(llm.apiKey) || llm.provider === 'ollama' || llm.provider === 'local-server';
  const width = boxWidth(122);
  const inner = width - 4;
  const leftW = Math.max(28, Math.floor((inner - 3) * 0.54));
  const rightW = inner - leftW - 3;
  const actions = buildSuggestedActions(llm, project)
    .slice(0, 3)
    .map((action) => `/${action.command.split(' ')[0]}`);
  const modeHints = [
    askMode ? statusPill('ask on', 'warn') : statusPill('ask off'),
    dryRunMode ? statusPill('dry-run on', 'warn') : statusPill('dry-run off'),
  ].join(chalk.hex(OLED.border)(' │ '));
  const health = project?.healthScore?.overall ?? 0;
  const healthColor = health >= 80 ? OLED.green : health >= 50 ? OLED.yellow : OLED.red;
  const trace =
    replTrace.length > 0
      ? replTrace.slice(-4)
      : [
          {
            at: new Date().toLocaleTimeString([], { hour12: false }),
            kind: 'system' as ReplTraceKind,
            message:
              'Workspace ready. Type / for commands, ' +
              bindLabel('palette', 'ctrl+k') +
              ' for palette, or ask in plain English.',
          },
        ];

  console.log('');
  console.log(`  ${chalk.hex(OLED.borderHot)(`╭${'─'.repeat(width - 2)}╮`)}`);
  const title = `${chalk.hex(OLED.accent).bold('CODETHON CLI')} ${chalk.hex(OLED.dim)('·')} ${chalk.hex(OLED.white).bold(theme.name === 'oled-dark' ? 'OLED Workspace' : `${themeDisplayName(theme.name)} Workspace`)} ${providerReady ? statusPill('AI READY', 'ready') : statusPill('SETUP NEEDED', 'warn')}`;
  console.log(`  ${chalk.hex(OLED.borderHot)('│')} ${padStyled(title, inner)} ${chalk.hex(OLED.borderHot)('│')}`);
  console.log(
    `  ${chalk.hex(OLED.borderHot)('├')}${chalk.hex(OLED.border)('─'.repeat(width - 2))}${chalk.hex(OLED.borderHot)('┤')}`,
  );

  const leftRows = [
    `${chalk.hex(OLED.dim)('Project')} ${chalk.hex(OLED.white).bold(project?.name || 'No active project')}`,
    `${chalk.hex(OLED.dim)('Phase')}   ${chalk.hex(OLED.text)(project?.sprintPhase || 'Not started')}`,
    `${chalk.hex(OLED.dim)('Stack')}   ${chalk.hex(OLED.text)(project?.stack || 'Unknown')}`,
    `${chalk.hex(OLED.dim)('Health')}  ${project ? chalk.hex(healthColor).bold(`${health}%`) : chalk.hex(OLED.dim)('N/A')}`,
    `${chalk.hex(OLED.dim)('Mode')}    ${modeHints}`,
  ];
  const rightRows = [
    `${chalk.hex(OLED.dim)('Provider')} ${chalk.hex(OLED.white).bold(getProviderDisplayName(llm.provider))}`,
    `${chalk.hex(OLED.dim)('Model')}    ${chalk.hex(OLED.text)(truncateText(llm.model || 'No model selected', rightW - 10))}`,
    `${chalk.hex(OLED.dim)('Input')}    ${chalk.hex(OLED.cyan).bold('/ command')} ${chalk.hex(OLED.dim)('or plain English')}`,
    `${chalk.hex(OLED.dim)('Palette')}  ${chalk.hex(OLED.cyan).bold(bindLabel('palette', 'ctrl+k'))}`,
    `${chalk.hex(OLED.dim)('Exit')}     ${chalk.hex(OLED.cyan).bold('/exit')} ${chalk.hex(OLED.dim)('or ' + bindLabel('exit', 'ctrl+d'))}`,
  ];
  for (let i = 0; i < Math.max(leftRows.length, rightRows.length); i++) {
    const left = padStyled(leftRows[i] || '', leftW);
    const right = padStyled(rightRows[i] || '', rightW);
    console.log(
      `  ${chalk.hex(OLED.borderHot)('│')} ${left} ${chalk.hex(OLED.border)('│')} ${right} ${chalk.hex(OLED.borderHot)('│')}`,
    );
  }

  console.log(
    `  ${chalk.hex(OLED.borderHot)('├')}${chalk.hex(OLED.border)('─'.repeat(width - 2))}${chalk.hex(OLED.borderHot)('┤')}`,
  );
  const actionText = `${chalk.hex(OLED.accent).bold('Suggested next actions')} ${chalk.hex(OLED.dim)(actions.length ? actions.join('  ') : '/help  /auth  /plan')}`;
  console.log(`  ${chalk.hex(OLED.borderHot)('│')} ${padStyled(actionText, inner)} ${chalk.hex(OLED.borderHot)('│')}`);
  console.log(
    `  ${chalk.hex(OLED.borderHot)('├')}${chalk.hex(OLED.border)('─'.repeat(width - 2))}${chalk.hex(OLED.borderHot)('┤')}`,
  );
  const traceTitle = `${chalk.hex(OLED.cyan).bold('Trace')} ${chalk.hex(OLED.dim)('live command activity and system hints')}`;
  console.log(`  ${chalk.hex(OLED.borderHot)('│')} ${padStyled(traceTitle, inner)} ${chalk.hex(OLED.borderHot)('│')}`);
  for (const item of trace) {
    const body = `${traceIcon(item.kind)} ${chalk.hex(OLED.dim)(item.at)} ${chalk.hex(OLED.text)(item.message)}`;
    console.log(`  ${chalk.hex(OLED.borderHot)('│')} ${padStyled(body, inner)} ${chalk.hex(OLED.borderHot)('│')}`);
  }
  console.log(`  ${chalk.hex(OLED.borderHot)(`╰${'─'.repeat(width - 2)}╯`)}`);
}

function pickSuggestion(): { cmd: string; desc: string; insert?: string } | null {
  if (suggestions.length === 0) return null;
  return suggestions[selectedSuggestion >= 0 ? selectedSuggestion : 0] || suggestions[0];
}

function applySuggestion(picked: { cmd: string; insert?: string }, runWhenComplete: boolean): void {
  const insert = picked.insert || picked.cmd;
  const commandName = insert.replace(/^\//, '').split(/\s+/)[0];
  const entry = getCommandByName(commandName);

  replaceEditorText(editor, insert);
  suggestions = [];
  selectedSuggestion = -1;
  scrollOffset = 0;
  suppressNextEmptySubmit = false;

  if (runWhenComplete && !entry?.requiresArg) {
    void submit();
    return;
  }

  if (entry?.requiresArg && !editor.text.endsWith(' ')) {
    insertText(editor, ' ');
  }

  renderInput();
}

/**
 * Tab in argument position: complete the last word from the filesystem.
 * Returns the replacement word, or null when there is nothing to add.
 */
function completeLastPathWord(partial: string): string | null {
  // Slash-commands own the leading '/': never treat them as paths.
  if (!partial || partial.startsWith('/')) return null;
  const slash = Math.max(partial.lastIndexOf('/'), partial.lastIndexOf('\\'));
  const dir = slash >= 0 ? partial.slice(0, slash + 1) : '.';
  let entries: PathEntry[];
  try {
    entries = fs
      .readdirSync(path.resolve(dir), { withFileTypes: true })
      .slice(0, 2000)
      .map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }));
  } catch {
    return null;
  }
  const { completed } = completePath(partial, entries);
  return completed && completed !== partial ? completed : null;
}

// ── Server-based execution (#326) ──
const DEFAULT_SERVER_URL = 'http://127.0.0.1:4096';

function getServerUrl(): string {
  return process.env.CODETHON_SERVER_URL ?? DEFAULT_SERVER_URL;
}

async function ensureServerRunning(): Promise<boolean> {
  const status = serviceStatusCommand();
  if (status.success && (status.data as { running?: boolean })?.running) {
    return true;
  }
  if (isServiceDisabled()) {
    logger.warn('Service auto-start is disabled. Run "ct service start" manually.');
    return false;
  }
  // Don't auto-start in test environments.
  if (process.env.NODE_ENV === 'test' || process.env.CODETHON_TEST === '1') {
    return false;
  }
  const result = await serviceStartCommand();
  if (!result.success) {
    logger.error('Failed to start the server. Run "ct service start" manually.');
    return false;
  }
  // Wait briefly for the server to be ready.
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const s = serviceStatusCommand();
    if (s.success && (s.data as { running?: boolean })?.running) {
      return true;
    }
  }
  logger.error('Server did not become ready in time. Run "ct service start" manually.');
  return false;
}

async function executeGoalViaServer(
  goal: string,
  onEvent: (event: { type: string; data: unknown }) => void,
): Promise<{ success: boolean; message?: string }> {
  const ready = await ensureServerRunning();
  if (!ready) {
    return { success: false, message: 'Server not available' };
  }

  const client = createClient(getServerUrl());
  let runId = '';
  try {
    const started = await client.run.execute(goal);
    runId = started.runId;
    onEvent({ type: 'start', data: { goal, runId } });

    await client.run.subscribe(runId, (event) => {
      onEvent({ type: event.type, data: event });
    });

    // Fetch final status.
    const run = await client.run.get(runId);
    onEvent({
      type: 'result',
      data: { runId, status: run.status, result: run.result, error: run.error },
    });

    return { success: run.status === 'completed', message: run.error };
  } catch (e: any) {
    const msg = e instanceof Error ? e.message : String(e);
    onEvent({ type: 'error', data: { runId, message: msg } });
    return { success: false, message: msg };
  }
}

function compactContextLine(): void {
  const state = new StateManager();
  const project = state.getProject();
  const llm = getLLMConfig();
  const providerReady = Boolean(llm.apiKey) || llm.provider === 'ollama' || llm.provider === 'local-server';
  const actions = buildSuggestedActions(llm, project)
    .slice(0, 2)
    .map((action) => `/${action.command.split(' ')[0]}`)
    .join(' ');
  const readiness = providerReady ? chalk.hex(OLED.green).bold('ready') : chalk.hex(OLED.yellow).bold('setup');
  console.log(
    `  ${chalk.hex(OLED.dim)('context')} ${readiness}` +
      `  ${chalk.hex(OLED.dim)('  project')} ${chalk.hex(OLED.white)(project?.name || 'none')}` +
      `  ${chalk.hex(OLED.dim)('  model')} ${chalk.hex(OLED.white)(truncateText(llm.model || 'none', 36))}` +
      `  ${chalk.hex(OLED.dim)('  next')} ${chalk.hex(OLED.cyan)(actions || '/help')}`,
  );
}

function shouldUseSimpleRepl(): boolean {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return true;
  if (process.env.CODETHON_SIMPLE_REPL === '1') return true;
  return false;
}

// ── Welcome splash (#286) ──
function renderWelcomeSplash(): void {
  const width = boxWidth(122);
  const inner = width - 4;
  const border = chalk.hex(OLED.borderHot);
  const borderSoft = chalk.hex(OLED.border);
  console.log('');
  console.log(`  ${border('╭')}${borderSoft('─'.repeat(width - 2))}${border('╮')}`);
  const title = `${chalk.hex(OLED.accent).bold('CODETHON')} ${chalk.hex(OLED.dim)('·')} ${chalk.hex(OLED.white).bold('Command Terminal')}`;
  console.log(`  ${border('│')} ${padStyled(title, inner)} ${border('│')}`);
  console.log(`  ${border('├')}${borderSoft('─'.repeat(width - 2))}${border('┤')}`);
  const blurb = `Autonomous agent CLI — type / for commands, or ask in plain English.`;
  console.log(`  ${border('│')} ${padStyled(chalk.hex(OLED.text)(blurb), inner)} ${border('│')}`);
  console.log(
    `  ${border('│')} ${padStyled(chalk.hex(OLED.dim)('Powered by JobLoop + layered config · CODETHON_HOME for global state'), inner)} ${border('│')}`,
  );
  console.log(`  ${border('╰')}${borderSoft('─'.repeat(width - 2))}${border('╯')}`);
  console.log('');
}

function getSuggestionMetrics(): { boxWidth: number; cmdWidth: number; descWidth: number } {
  const terminalWidth = process.stdout.columns || 80;
  const boxWidth = Math.max(52, terminalWidth - 4);
  const contentWidth = boxWidth - 4;
  const cmdWidth = Math.max(20, Math.min(32, Math.floor(contentWidth * 0.34)));
  const descWidth = Math.max(8, contentWidth - cmdWidth - 3);
  return { boxWidth, cmdWidth, descWidth };
}

function clearRenderArea(): void {
  process.stdout.write('\r');
  if (prevCursorRow > 0) moveCursor(process.stdout, 0, -prevCursorRow);
  clearScreenDown(process.stdout);
}

function detachInputHandlers(): void {
  process.stdin.removeListener('keypress', handleKeypress);
  try {
    process.stdout.write('\x1b[?2004l');
  } catch {}
  try {
    process.stdin.setRawMode(false);
  } catch {}
}

function attachInputHandlers(): void {
  resetSimplePromptSession();
  if (!keypressEventsBound) {
    (readline as any).emitKeypressEvents(process.stdin);
    process.stdin.setEncoding('utf8');
    keypressEventsBound = true;
  }
  process.stdin.removeListener('keypress', handleKeypress);
  process.stdin.on('keypress', handleKeypress);
  try {
    process.stdin.setRawMode(true);
  } catch {}
  try {
    process.stdout.write('\x1b[?2004h');
  } catch {}
  process.stdin.resume();
}

function insertTextAtCursor(text: string): void {
  if (!text) return;
  insertText(editor, text);
  suppressNextEmptySubmit = false;
  renderInput();
}

function renderInput(): void {
  if (commandInFlight) return;

  computeSuggestions();
  const inputBoxWidth = boxWidth(122);
  const inputInnerWidth = inputBoxWidth - 4;
  // Active agent (#198) rides in the prompt prefix: "CodeThon [plan] >".
  // During Ctrl+R search the classic indicator leads: (reverse-i-search)`q':.
  const searchIndicator = reverseSearchState.active ? `(reverse-i-search)\`${reverseSearchState.query}': ` : '';
  const activePromptStr =
    searchIndicator + (activeAgentName ? `${promptStr.replace(/ $/, '')} [${activeAgentName}] ` : promptStr);
  const activePromptWidth = stripAnsi(activePromptStr).length;
  const layout = buildPromptLayout(editor.text, editor.cursor, inputInnerWidth, activePromptWidth);
  const inputLines = layout.lines;
  const { boxWidth: sugBoxWidth, cmdWidth, descWidth } = getSuggestionMetrics();
  const visibleSugs = Math.min(suggestions.length, MAX_VISIBLE);
  const suggHeight = suggestions.length > 0 ? visibleSugs + 3 : 0;
  const inputBlockRows = inputLines.length + 2;

  clearRenderArea();

  const border = chalk.hex(OLED.borderHot);
  const borderSoft = chalk.hex(OLED.border);
  process.stdout.write(`  ${border('╭')}${borderSoft('─'.repeat(inputBoxWidth - 2))}${border('╮')}\n`);
  for (let i = 0; i < inputLines.length; i++) {
    const prefix = i === 0 ? activePromptStr : ' '.repeat(activePromptWidth);
    const raw = `${prefix}${inputLines[i] ?? ''}`;
    const padded = padStyled(raw, inputInnerWidth);
    process.stdout.write(`  ${border('│')} ${padded} ${border('│')}\n`);
  }
  const hint =
    suggestions.length > 0
      ? `↑↓ navigate  Tab complete  Enter run  Esc close`
      : activeAgentName
        ? `Agent: ${activeAgentName} · Tab (empty input) cycles · Type / for commands`
        : `Type / for commands · ${bindLabel('palette', 'ctrl+k')} palette · ${bindLabel('newline', 'shift+enter')} newline`;
  const bottomLabel = ` ${hint} `;
  const bottomFill = Math.max(0, inputBoxWidth - 2 - stripAnsi(bottomLabel).length);
  process.stdout.write(
    `  ${border('╰')}${chalk.hex(OLED.dim)(bottomLabel)}${borderSoft('─'.repeat(bottomFill))}${border('╯')}\n`,
  );

  if (suggestions.length > 0) {
    const sugBorder = theme.rgb(theme.colors.border);
    process.stdout.write(`  ${sugBorder}\u250C${'\u2500'.repeat(sugBoxWidth - 2)}\u2510${theme.reset()}\n`);

    for (let i = 0; i < visibleSugs; i++) {
      const idx = scrollOffset + i;
      const s = suggestions[idx];
      const selected = idx === selectedSuggestion;
      const prefix = selected ? '\u25B6 ' : '  ';
      const cmdRaw = s.cmd;
      const truncatedCmd = truncateText(cmdRaw, cmdWidth);
      const cmdPadded =
        truncatedCmd.length >= cmdWidth ? truncatedCmd : truncatedCmd + ' '.repeat(cmdWidth - truncatedCmd.length);
      const cmdStyled = selected ? chalk.hex(OLED.white).bold(cmdPadded) : chalk.hex(OLED.cyan)(cmdPadded);
      const descMax = Math.max(4, descWidth - (selected ? 1 : 0));
      const descRaw = truncateText(s.desc, descMax);
      const descPadded = descRaw + ' '.repeat(Math.max(0, descWidth - stripAnsi(descRaw).length));
      const descStyled = selected ? chalk.hex(OLED.text)(descPadded) : chalk.hex(OLED.dim)(descPadded);
      const bg = selected ? theme.bgRgb({ r: 16, g: 24, b: 22 }) : '';
      const line = `  ${sugBorder}\u2502${theme.reset()} ${bg}${prefix}${cmdStyled} ${descStyled}${theme.reset()} ${sugBorder}\u2502${theme.reset()}`;
      process.stdout.write(line + '\n');
    }

    const range = `${Math.min(scrollOffset + 1, suggestions.length)}-${Math.min(scrollOffset + visibleSugs, suggestions.length)} of ${suggestions.length}`;
    const footer = ` ${range} · ↑↓ move · Tab complete · Enter run `;
    const footerFill = Math.max(0, sugBoxWidth - 2 - stripAnsi(footer).length);
    process.stdout.write(
      `  ${sugBorder}\u2502${theme.reset()}${chalk.hex(OLED.dim)(footer)}${chalk.hex(OLED.border)(' '.repeat(footerFill))}${sugBorder}\u2502${theme.reset()}\n`,
    );
    process.stdout.write(`  ${sugBorder}\u2514${'\u2500'.repeat(sugBoxWidth - 2)}\u2518${theme.reset()}\n`);
  }

  const linesUp = inputBlockRows + suggHeight - (1 + layout.cursorRow);
  moveCursor(process.stdout, 0, -linesUp);
  cursorTo(process.stdout, 4 + layout.cursorCol);

  prevCursorRow = 1 + layout.cursorRow;
}

async function ensureReplAiReady(commandLabel: string): Promise<boolean> {
  const { validateProviderConfig } = await import('../utils/config');
  const check = validateProviderConfig();
  if (check.ok) return true;

  logger.warn(`${commandLabel} needs a configured AI provider.`);
  logger.info(check.message);
  logger.info(
    `  ${chalk.hex('#899691')('Run')} ${chalk.hex('#74d7ff')('/auth add')} ${chalk.hex('#899691')('or')} ${chalk.hex('#74d7ff')('/onboard')} ${chalk.hex('#899691')('to finish setup.')}`,
  );

  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    return false;
  }

  const openSetup = await promptConfirm({
    message: 'Open the guided setup now?',
    defaultValue: true,
  });

  if (!openSetup) return false;

  const result = await onboardCommand(false);
  if (!result.success) return false;

  return validateProviderConfig().ok;
}

async function handleInput(input: string): Promise<void> {
  const trimmed = input.trim();
  if (!trimmed) return;
  lastDispatchSuccess = null;
  // Persistent command history (#98): every dispatched line (both loops funnel here).
  historyStore.append(trimmed);
  history = [...historyStore.entries()];
  historyIdx = 0;

  const cmd = trimmed.split(/\s+/)[0].toLowerCase();
  const args = trimmed.split(/\s+/).slice(1);

  if (cmd === '/exit' || cmd === '/quit') {
    console.log('');
    logger.info('Goodbye.');
    console.log('');
    markReplSessionCompleted();
    process.exit(0);
  }
  if (trimmed === '/') {
    showCommandSuggestions('/');
    return;
  }
  if (trimmed === '/help' || trimmed === '/commands' || trimmed === '/?') {
    showCategorizedReplHelp();
    return;
  }
  if (trimmed === '/clear') {
    clearCommand();
    return;
  }

  if (trimmed.startsWith('/')) {
    if (AI_REPL_COMMANDS.has(cmd) && !(await ensureReplAiReady(cmd))) {
      return;
    }
    if (cmd === '/explain') {
      if (!args.length) {
        logger.warn('Usage: /explain <file>');
        return;
      }
      await invokeHandler(explainCommand, [args.join(' ')]);
    } else if (cmd === '/execute' || cmd === '/auto') {
      if (!args.length) {
        logger.warn(`Usage: ${cmd} <goal>`);
        return;
      }
      await invokeHandler(executeCommand, [args.join(' '), askMode, dryRunMode]);
    } else if (cmd === '/build') {
      await invokeHandler(buildCommand, [args.join(' '), askMode, dryRunMode]);
    } else if (cmd === '/autofix') {
      await invokeHandler(autofixCommand, [askMode, dryRunMode]);
    } else if (cmd === '/plan') {
      await invokeHandler(planCommand, [args.join(' ')]);
    } else if (cmd === '/run') {
      if (!args.length) {
        logger.warn('Usage: /run <command>');
        return;
      }
      await invokeHandler(runCommand, [args, askMode]);
    } else if (cmd === '/auth') {
      await invokeHandler(handleAuth, [args]);
    } else {
      const handler = CMD_HANDLERS[cmd];
      if (handler) {
        await invokeHandler(handler, args);
      } else {
        // Markdown user commands (#149): built-ins win above; user
        // commands expand templates and route to NL or execute.
        const invocation = resolveUserCommandInvocation(cmd.slice(1), args.join(' '), { cwd: process.cwd() });
        if (invocation?.kind === 'error') {
          logger.warn(invocation.message);
        } else if (invocation) {
          if (!(await ensureReplAiReady(cmd))) {
            return;
          }
          if (invocation.kind === 'execute') {
            await invokeHandler(executeCommand, [
              invocation.text,
              askMode,
              dryRunMode,
              false,
              undefined,
              { executionContext: invocation.executionContext, modelOverride: invocation.modelOverride },
            ]);
          } else {
            await invokeHandler(() => runReplNlTurn(invocation.text), []);
          }
        } else {
          // Skills (#151): `/skill-name rest` prepends the skill body as context.
          const skillInvocation = resolveSkillInvocation(trimmed, discoverSkills({ cwd: process.cwd() }));
          if (skillInvocation) {
            if (!(await ensureReplAiReady(cmd))) {
              return;
            }
            await invokeHandler(() => runReplNlTurn(skillInvocation.text), []);
          } else if (args.length === 0) {
            showCommandSuggestions(cmd);
          } else {
            logger.warn(`Unknown: ${cmd}. Try /help.`);
          }
        }
      }
    }
  } else if (/^ct\s+/i.test(trimmed)) {
    const rest = trimmed.slice(3).trim();
    const rp = rest.split(/\s+/);
    const entry = CT_HANDLERS[rp[0].toLowerCase()];
    if (entry) {
      const ctCommand = rp[0].toLowerCase();
      if (
        [
          'plan',
          'roadmap',
          'architect',
          'build',
          'execute',
          'auto',
          'debug',
          'deploy',
          'readme',
          'launch',
          'startup',
          'learn',
          'analyze',
          'autofix',
          'summarize',
          'recover',
          'explain',
        ].includes(ctCommand)
      ) {
        if (!(await ensureReplAiReady(`ct ${ctCommand}`))) {
          return;
        }
      }
      if (entry.needsArg && !rp.slice(1).length) {
        logger.warn(`Usage: ct ${rp[0]} <argument>`);
        return;
      }
      const subCmd = ctCommand;
      if (subCmd === 'build') await invokeHandler(buildCommand, [rp.slice(1).join(' '), askMode, dryRunMode]);
      else if (subCmd === 'autofix') await invokeHandler(autofixCommand, [askMode, dryRunMode]);
      else if (subCmd === 'execute' || subCmd === 'auto')
        await invokeHandler(executeCommand, [rp.slice(1).join(' '), askMode, dryRunMode]);
      else if (subCmd === 'run') await invokeHandler(runCommand, [rp.slice(1).join(' '), askMode]);
      else if (subCmd === 'auth') await invokeHandler(handleAuth, [rp.slice(1)]);
      else if (subCmd === 'plan' || subCmd === 'explain') await invokeHandler(entry.fn, [rp.slice(1).join(' ')]);
      else await invokeHandler(entry.fn, rp.slice(1));
    } else {
      if (!(await ensureReplAiReady('AI request'))) {
        return;
      }
      await invokeHandler(() => runReplNlTurn(rest), []);
    }
  } else {
    const entry = getCommandByName(cmd);
    if (entry) {
      if (AI_COMMAND_NAMES.has(entry.name) && !(await ensureReplAiReady(entry.name))) {
        return;
      }
      if (entry.requiresArg && !args.length) {
        logger.warn(`Usage: ${entry.usage}`);
        return;
      }

      if (entry.name === 'help') {
        showCategorizedReplHelp();
      } else if (entry.name === 'clear') {
        clearCommand();
      } else if (entry.name === 'exit') {
        console.log('');
        logger.info('Goodbye.');
        console.log('');
        markReplSessionCompleted();
        process.exit(0);
      } else if (entry.name === 'build') {
        await invokeHandler(buildCommand, [args.join(' '), askMode, dryRunMode]);
      } else if (entry.name === 'autofix') {
        await invokeHandler(autofixCommand, [askMode, dryRunMode]);
      } else if (entry.name === 'execute' || entry.name === 'auto') {
        const preset = activeAgentPreset();
        if (preset) {
          const presetModel = preset.model ? parseModelRef(preset.model) : null;
          await invokeHandler(executeCommand, [
            args.join(' '),
            askMode,
            dryRunMode,
            false,
            undefined,
            {
              agentPreset: preset,
              executionContext: preset.systemPrompt || undefined,
              modelOverride: presetModel ?? undefined,
            },
          ]);
        } else {
          await invokeHandler(executeCommand, [args.join(' '), askMode, dryRunMode]);
        }
      } else if (entry.name === 'agent') {
        handleAgentCommand(args);
      } else if (entry.name === 'run') {
        if (!args.length) {
          logger.warn('Usage: run <command>');
          return;
        }
        await invokeHandler(runCommand, [args, askMode]);
      } else if (entry.name === 'auth') {
        await invokeHandler(handleAuth, [args]);
      } else {
        const handler = CT_HANDLERS[entry.name];
        if (handler) {
          if (entry.name === 'plan' || entry.name === 'explain') await invokeHandler(handler.fn, [args.join(' ')]);
          else await invokeHandler(handler.fn, args);
        }
      }
      return;
    }

    // @agent mentions (#160): route to execute with preset context/model.
    if (trimmed.startsWith('@')) {
      const mention = parseAgentMention(trimmed, discoverAgentPresets({ cwd: process.cwd() }));
      if (mention && 'error' in mention) {
        logger.warn(mention.error);
        return;
      }
      if (mention) {
        if (!mention.rest) {
          logger.warn(`Usage: @${mention.preset.name} <prompt>`);
          return;
        }
        if (!(await ensureReplAiReady(`@${mention.preset.name}`))) {
          return;
        }
        const presetModel = mention.preset.model ? parseModelRef(mention.preset.model) : null;
        await invokeHandler(executeCommand, [
          mention.rest,
          askMode,
          dryRunMode,
          false,
          undefined,
          {
            agentPreset: mention.preset,
            executionContext: mention.preset.systemPrompt || undefined,
            modelOverride: presetModel ?? undefined,
          },
        ]);
        return;
      }
    }

    if (args.length === 0) {
      // #318: only unambiguous command prefixes hijack the submit;
      // fuzzy matches would swallow plain English ("hi" ⊂ "architect").
      const matches = findSubmitSuggestions(trimmed);
      if (matches.length > 0) {
        showCommandSuggestions(trimmed, false);
        return;
      }
    }

    if (!(await ensureReplAiReady('AI request'))) {
      return;
    }
    await invokeHandler(() => runReplNlTurn(trimmed), []);
  }
}

async function simpleReplLoop(): Promise<void> {
  try {
    process.stdin.setRawMode(false);
  } catch {}
  let printedBanner = false;
  let lastSetupWarning = '';

  while (true) {
    if (!printedBanner) {
      renderWelcomeSplash();
      contextBanner();
      console.log('');
      printedBanner = true;
    } else if (suppressNextContextLine) {
      suppressNextContextLine = false;
    } else {
      compactContextLine();
    }

    const { validateProviderConfig } = await import('../utils/config');
    const check = validateProviderConfig();
    if (!check.ok && check.message !== lastSetupWarning) {
      logger.warn(check.message.replace('No API key', 'No API key configured'));
      pushTrace('warning', 'AI provider setup is incomplete. Run /auth add or /onboard.');
      console.log('');
      lastSetupWarning = check.message;
    }

    let answer = '';
    try {
      answer = await promptLine(`${promptStr}`);
    } catch (error) {
      if (error instanceof PromptCancelledError) {
        console.log('');
        logger.info('Goodbye.');
        console.log('');
        return;
      }
      throw error;
    }

    const trimmed = answer.trim();
    if (!trimmed) {
      continue;
    }

    if (trimmed === '/exit' || trimmed === '/quit') {
      console.log('');
      logger.info('Goodbye.');
      console.log('');
      return;
    }

    try {
      commandInFlight = true;
      await executeGoalViaServer(trimmed, (event) => {
        const { type, data } = event;
        if (type === 'status') {
          const s = data as { phase?: string; description?: string; done?: boolean; error?: string };
          const phase = s.phase ?? 'running';
          const desc = s.description ?? '';
          const done = s.done ?? false;
          const err = s.error ?? '';
          pushTrace(done ? (err ? 'error' : 'success') : 'command', `${phase}: ${desc}${err ? ` (${err})` : ''}`);
        } else if (type === 'token') {
          pushTrace('command', (data as { text?: string }).text ?? '');
        } else if (type === 'result') {
          const r = data as { success?: boolean; error?: string };
          pushTrace(r.success ? 'success' : 'error', r.error ?? `${trimmed} completed`);
        } else if (type === 'error') {
          pushTrace('error', (data as { message?: string }).message ?? 'Unknown error');
        } else if (type === 'start') {
          pushTrace('system', `Server run started: ${(data as { goal?: string }).goal ?? ''}`);
        }
      });
    } catch (e: any) {
      if (e instanceof PromptCancelledError) {
        logger.warn('Cancelled.');
        pushTrace('warning', `${trimmed} cancelled`);
      } else {
        const { formatApiError } = await import('../utils/api-error');
        logger.error(formatApiError(e));
        pushTrace('error', `${trimmed} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      commandInFlight = false;
    }
  }
}

async function handleAuth(args: string[]): Promise<void> {
  const sub = args[0]?.toLowerCase();
  if (!sub || sub === 'list') {
    await authListCommand();
  } else if (sub === 'add') {
    await authAddCommand();
  } else if (sub === 'test') {
    await authTestCommand(args[1]);
  } else if (sub === 'switch') {
    await authSwitchCommand();
  } else if (sub === 'remove') {
    await authRemoveCommand(args[1]);
  } else if (sub === 'logout') {
    await authLogoutCommand();
  } else {
    logger.warn(`Unknown auth subcommand: ${sub}. Try: add, list, test, switch, remove, logout`);
  }
}

async function submit(): Promise<void> {
  if (commandInFlight) return;
  reverseSearchState = createReverseSearchState();

  const input = editor.text;

  clearRenderArea();

  suggestions = [];
  selectedSuggestion = -1;
  scrollOffset = 0;
  resetEditor(editor);
  lastSuggestionInput = '';
  prevCursorRow = 0;

  console.log('');

  const trimmed = input.trim();

  if (trimmed) {
    commandInFlight = true;
    detachInputHandlers();
    const startedAt = Date.now();
    pushTrace('command', trimmed);
    try {
      // Execution commands run via the HTTP server (client-server model).
      // Everything else (auth, config, status, etc.) runs in-process.
      const isExecutionCmd =
        trimmed.startsWith('/execute ') ||
        trimmed.startsWith('/auto ') ||
        trimmed.startsWith('/build ') ||
        trimmed.startsWith('/autofix') ||
        trimmed.startsWith('/plan ') ||
        (!trimmed.startsWith('/') && trimmed !== '/' && trimmed !== '');

      if (isExecutionCmd) {
        // Extract the goal: strip the leading command word.
        const cleanGoal = trimmed.startsWith('/') ? trimmed.slice(trimmed.indexOf(' ') + 1) : trimmed;
        await executeGoalViaServer(cleanGoal, (event) => {
          const { type, data } = event;
          if (type === 'status') {
            const s = data as { phase?: string; description?: string; done?: boolean; error?: string };
            const phase = s.phase ?? 'running';
            const desc = s.description ?? '';
            const done = s.done ?? false;
            const err = s.error ?? '';
            pushTrace(done ? (err ? 'error' : 'success') : 'command', `${phase}: ${desc}${err ? ` (${err})` : ''}`);
          } else if (type === 'token') {
            pushTrace('command', (data as { text?: string }).text ?? '');
          } else if (type === 'result') {
            const r = data as { success?: boolean; error?: string };
            pushTrace(r.success ? 'success' : 'error', r.error ?? `${cleanGoal} completed`);
          } else if (type === 'error') {
            pushTrace('error', (data as { message?: string }).message ?? 'Unknown error');
          } else if (type === 'start') {
            pushTrace('system', `Server run started: ${(data as { goal?: string }).goal ?? ''}`);
          }
        });
      } else {
        await handleInput(trimmed);
        if (lastDispatchSuccess === false) {
          pushTrace('error', `${trimmed} failed`);
        } else {
          pushTrace('success', `${trimmed} completed in ${Date.now() - startedAt}ms`);
        }
      }
    } catch (e: any) {
      if (e instanceof PromptCancelledError) {
        logger.warn('Cancelled.');
        pushTrace('warning', `${trimmed} cancelled`);
      } else {
        const { formatApiError } = await import('../utils/api-error');
        logger.error(formatApiError(e));
        pushTrace('error', `${trimmed} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      commandInFlight = false;
      attachInputHandlers();
      suppressNextEmptySubmit = true;
    }
  }

  if (suppressNextContextLine) {
    suppressNextContextLine = false;
    prevCursorRow = 0;
    renderInput();
    return;
  }

  prevCursorRow = 0;
  renderInput();
}

export function handleKeypress(str: string, key: any): void {
  if (!key) key = {};

  // Bracketed paste (#99): pasted text inserts without submitting, even
  // when its newlines arrive inside the paste markers.
  if (str) {
    const pasteInserts = pasteAccumulator.feed(str);
    if (pasteInserts !== null) {
      for (const t of pasteInserts) insertTextAtCursor(t);
      return;
    }
  }

  // Configurable chords (#164): resolved once per keypress from the
  // single parseChord/normalizeKeypress source. Ctrl+C (cancel) and
  // Ctrl+L (clear) stay fixed and are not bindable actions. When no
  // keybinds were configured (tests, embedded use), kbAction is
  // undefined and every block below must keep its historical default
  // condition as fallback — replCommand always configures them.
  const kbAction = activeKeybinds ? actionForKeypress(str, key, activeKeybinds) : undefined;

  if (key.ctrl && key.name === 'c') {
    clearRenderArea();
    resetEditor(editor);
    suggestions = [];
    selectedSuggestion = -1;
    scrollOffset = 0;
    prevCursorRow = 0;
    process.stdout.write('^C\n');
    renderInput();
    return;
  }

  // Ctrl+R: reverse history search (classic shell reflex; not remappable).
  if (key.ctrl && key.name === 'r') {
    if (!reverseSearchState.active) {
      reverseSearchDraft = editor.text;
      reverseSearchState = { active: true, query: '', matchIndex: searchBackward(history, '') };
    } else {
      // Another Ctrl+R walks to the next older match; at the oldest match
      // it stays there (no wraparound, like classic readline).
      const older = searchBackward(history, reverseSearchState.query, reverseSearchState.matchIndex ?? history.length);
      if (older !== null) reverseSearchState.matchIndex = older;
    }
    if (reverseSearchState.matchIndex !== null) {
      replaceEditorText(editor, history[reverseSearchState.matchIndex]);
    }
    renderInput();
    return;
  }
  if (reverseSearchState.active) {
    if (key.name === 'escape') {
      reverseSearchState = createReverseSearchState();
      replaceEditorText(editor, reverseSearchDraft);
      renderInput();
      return;
    }
    if (key.name === 'return' || key.name === 'enter') {
      reverseSearchState = createReverseSearchState();
      void submit();
      return;
    }
    if (key.name === 'backspace') {
      reverseSearchState.query = reverseSearchState.query.slice(0, -1);
    } else if (str && !key.ctrl && !key.meta) {
      reverseSearchState.query += str;
    } else {
      // Any other key ends the search, keeping the match in the editor.
      reverseSearchState = createReverseSearchState();
      renderInput();
      return;
    }
    reverseSearchState.matchIndex = searchBackward(history, reverseSearchState.query);
    if (reverseSearchState.matchIndex !== null) {
      replaceEditorText(editor, history[reverseSearchState.matchIndex]);
    }
    renderInput();
    return;
  }

  if (kbAction === 'palette' || (!activeKeybinds && key.ctrl && key.name === 'k')) {
    replaceEditorText(editor, '/');
    suggestions = [];
    selectedSuggestion = -1;
    scrollOffset = 0;
    suppressNextEmptySubmit = false;
    renderInput();
    return;
  }

  if (kbAction === 'exit' || (!activeKeybinds && key.ctrl && key.name === 'd')) {
    if (editor.text.length === 0) {
      console.log('');
      logger.info('Goodbye.');
      markReplSessionCompleted();
      process.exit(0);
    }
    return;
  }

  // Newline action (#164) sits before submit so remaps like ctrl+enter
  // insert instead of submitting; the default shift+enter never matched
  // the submit condition below, so default behavior is unchanged.
  if (kbAction === 'newline' || (!activeKeybinds && key.name === 'return' && key.shift)) {
    insertText(editor, '\n');
    renderInput();
    return;
  }

  if (key.name === 'return' && !key.shift) {
    if (suppressNextEmptySubmit && editor.text.trim() === '') {
      suppressNextEmptySubmit = false;
      return;
    }
    const picked = pickSuggestion();
    const inputIsOnlyCommandFragment = editor.text.trim().startsWith('/') && !editor.text.trim().includes(' ');
    if (picked && inputIsOnlyCommandFragment && editor.text.trim() !== (picked.insert || picked.cmd)) {
      suppressNextEmptySubmit = false;
      applySuggestion(picked, true);
      return;
    }
    suppressNextEmptySubmit = false;
    void submit();
    return;
  }

  // Word editing (#99) — must precede plain backspace (Alt+Backspace
  // arrives with name 'backspace' + meta).
  if (
    kbAction === 'deleteWordBack' ||
    (!activeKeybinds && ((key.ctrl && key.name === 'w') || (key.meta && key.name === 'backspace')))
  ) {
    suppressNextEmptySubmit = false;
    if (deleteWordBack(editor)) renderInput();
    return;
  }
  if (kbAction === 'wordLeft' || (!activeKeybinds && key.meta && key.name === 'b')) {
    wordLeft(editor);
    renderInput();
    return;
  }
  if (kbAction === 'wordRight' || (!activeKeybinds && key.meta && key.name === 'f')) {
    wordRight(editor);
    renderInput();
    return;
  }
  if (kbAction === 'deleteWordForward' || (!activeKeybinds && key.meta && key.name === 'd')) {
    suppressNextEmptySubmit = false;
    if (deleteWordForward(editor)) renderInput();
    return;
  }
  if (kbAction === 'killToStart' || (!activeKeybinds && key.ctrl && key.name === 'u')) {
    suppressNextEmptySubmit = false;
    if (killToStart(editor)) renderInput();
    return;
  }
  if (kbAction === 'home' || (!activeKeybinds && key.ctrl && key.name === 'a')) {
    home(editor);
    renderInput();
    return;
  }
  if (kbAction === 'end' || (!activeKeybinds && key.ctrl && key.name === 'e')) {
    end(editor);
    renderInput();
    return;
  }

  if (key.name === 'backspace') {
    suppressNextEmptySubmit = false;
    if (backspace(editor)) renderInput();
    return;
  }

  if (key.name === 'delete') {
    suppressNextEmptySubmit = false;
    if (deleteForward(editor)) renderInput();
    return;
  }

  if (key.name === 'left') {
    if (moveEditorCursor(editor, -1)) renderInput();
    return;
  }

  if (key.name === 'right') {
    if (moveEditorCursor(editor, 1)) renderInput();
    return;
  }

  if (key.name === 'home') {
    home(editor);
    renderInput();
    return;
  }

  if (key.name === 'end') {
    end(editor);
    renderInput();
    return;
  }

  if (key.name === 'tab') {
    // Empty input: cycle the active agent (#198) instead of completing.
    if (editor.text.trim() === '') {
      cycleActiveAgent();
      return;
    }
    const picked = pickSuggestion();
    if (picked) {
      const words = editor.text.split(/\s+/);
      const lastWord = words[words.length - 1] || '';
      const prefix = editor.text.slice(0, editor.text.length - lastWord.length);
      replaceEditorText(editor, prefix + (picked.insert || picked.cmd) + ' ');
      suggestions = [];
      selectedSuggestion = -1;
      scrollOffset = 0;
      suppressNextEmptySubmit = false;
      renderInput();
    } else {
      const words = editor.text.split(/\s+/);
      const lastWord = words[words.length - 1] || '';
      const matches = ALL_CMDS.filter(
        (c) => c.toLowerCase().startsWith(lastWord.toLowerCase()) && c.length > lastWord.length,
      );
      if (matches.length === 1) {
        const prefix = editor.text.slice(0, editor.text.length - lastWord.length);
        replaceEditorText(editor, prefix + matches[0] + ' ');
        suppressNextEmptySubmit = false;
        renderInput();
      } else {
        // No unique command: complete the word as a file path.
        const completed = completeLastPathWord(lastWord);
        if (completed) {
          const prefix = editor.text.slice(0, editor.text.length - lastWord.length);
          replaceEditorText(editor, prefix + completed);
          suppressNextEmptySubmit = false;
          renderInput();
        }
      }
    }
    return;
  }

  if (key.name === 'escape') {
    suggestions = [];
    selectedSuggestion = -1;
    scrollOffset = 0;
    renderInput();
    return;
  }

  // ── Up / Down: navigate suggestions or history ──
  if (key.name === 'up') {
    if (suggestions.length > 0) {
      if (selectedSuggestion <= 0) selectedSuggestion = suggestions.length - 1;
      else selectedSuggestion--;

      // Auto-scroll: if selected goes above visible window, scroll up
      if (selectedSuggestion < scrollOffset) scrollOffset = selectedSuggestion;
      if (selectedSuggestion >= scrollOffset + MAX_VISIBLE) scrollOffset = selectedSuggestion - MAX_VISIBLE + 1;
      if (scrollOffset < 0) scrollOffset = 0;

      renderInput();
    } else if (history.length > 0 && historyIdx < history.length) {
      historyIdx++;
      replaceEditorText(editor, history[history.length - historyIdx]);
      suppressNextEmptySubmit = false;
      renderInput();
    }
    return;
  }

  if (key.name === 'down') {
    if (suggestions.length > 0) {
      if (selectedSuggestion < 0) selectedSuggestion = 0;
      else selectedSuggestion = (selectedSuggestion + 1) % suggestions.length;

      // Auto-scroll: if selected goes below visible window, scroll down
      if (selectedSuggestion >= scrollOffset + MAX_VISIBLE) scrollOffset = selectedSuggestion - MAX_VISIBLE + 1;
      if (selectedSuggestion < scrollOffset) scrollOffset = selectedSuggestion;
      if (scrollOffset < 0) scrollOffset = 0;

      renderInput();
    } else if (historyIdx > 0) {
      historyIdx--;
      replaceEditorText(editor, historyIdx === 0 ? '' : history[history.length - historyIdx]);
      suppressNextEmptySubmit = false;
      renderInput();
    }
    return;
  }

  if (key.ctrl && key.name === 'l') {
    process.stdout.write('\x1bc');
    console.log('');
    contextBanner();
    console.log('');
    prevCursorRow = 0;
    renderInput();
    return;
  }

  if (str && str.length === 1) {
    // Ignore control characters that aren't bound
    if (key.ctrl) return;
    insertTextAtCursor(str);
    return;
  }

  if (str && str.length > 1) {
    if (key.ctrl) return;

    const normalized = str
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');

    if (!normalized) return;
    insertTextAtCursor(normalized);
    return;
  }
}

export async function replCommand(ask = false, dryRun = false, sessionOptions: ReplSessionOptions = {}): Promise<void> {
  askMode = ask;
  dryRunMode = dryRun;
  configureReplKeybinds(process.cwd());
  try {
    replSessionState = openReplSession(sessionOptions);
    if (replSessionState.sessionId) {
      const resumed = replSessionState.forkedFrom
        ? `Forked session ${replSessionState.forkedFrom} → ${replSessionState.sessionId} (${replSessionState.history.length} message(s))`
        : `Continuing session ${replSessionState.sessionId} (${replSessionState.history.length} message(s))`;
      logger.info(resumed);
      pushTrace('system', resumed);
    }
  } catch (err) {
    logger.warn(err instanceof Error ? err.message : String(err));
    replSessionState = openReplSession();
  }
  historyStore = createReplHistoryStore();
  history = historyStore.load();
  historyIdx = 0;
  if (replTrace.length === 0) {
    pushTrace('system', 'REPL ready. Type / for commands or ask in plain English.');
    pushTrace(
      'system',
      'Use ' + bindLabel('palette', 'ctrl+k') + ' for palette, Tab to complete, ↑↓ for history and suggestions.',
    );
  }

  if (shouldUseSimpleRepl()) {
    await simpleReplLoop();
    markReplSessionCompleted();
    return;
  }

  renderWelcomeSplash();
  contextBanner();
  console.log('');

  const { validateProviderConfig } = await import('../utils/config');
  const check = validateProviderConfig();
  if (!check.ok) {
    logger.warn(check.message.replace('No API key', 'No API key configured'));
    pushTrace('warning', 'AI provider setup needed before AI commands can run.');
    console.log('');
  }

  resetEditor(editor);
  prevCursorRow = 0;
  historyIdx = 0;
  suggestions = [];
  selectedSuggestion = -1;
  scrollOffset = 0;

  if (!resizeHandlerBound) {
    process.stdout.on('resize', scheduleResizeRender);
    resizeHandlerBound = true;
  }

  attachInputHandlers();
  renderInput();
}
