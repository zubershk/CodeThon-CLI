import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from '../utils/home';
import { writeFileAtomic } from '../utils/file-utils';

/**
 * JSON-file storage layer (#330).
 *
 * Uses one JSON file per channel: CODETHON_HOME/<channel>/ct.json
 * Channels default to 'default'; CODETHON_CHANNEL env var overrides.
 *
 * Collections are stored as top-level keys in the JSON file:
 *   sessions       - session metadata
 *   messages       - individual messages within sessions
 *   events         - execution events (tool calls, status changes, etc.)
 *   snapshots      - filesystem snapshots for undo/redo
 *
 * Writes are atomic per file (temp file + rename via writeFileAtomic),
 * but there is no cross-process locking: concurrent writers can lose
 * updates. This module intentionally keeps the lightweight JSON store
 * used elsewhere in the CLI rather than claiming a database engine.
 */

export type Channel = 'default' | string;

export interface SessionRow {
  sessionId: string;
  projectKey: string;
  kind: string;
  title: string | null;
  status: 'open' | 'completed' | 'failed' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  lastSeq: number;
}

export interface MessageRow {
  messageId: string;
  sessionId: string;
  seq: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  createdAt: string;
}

export interface EventRow {
  eventId: string;
  sessionId: string;
  seq: number;
  type: string;
  data: string; // JSON string
  timestamp: string;
}

export interface SnapshotRow {
  snapshotId: string;
  sessionId: string;
  seq: number;
  filePath: string;
  content: string | null;
  createdAt: string;
}

interface StorageData {
  sessions: Record<string, SessionRow>;
  messages: Record<string, MessageRow[]>;
  events: Record<string, EventRow[]>;
  snapshots: Record<string, SnapshotRow[]>;
}

let storageData: StorageData | null = null;
let channelInstance: Channel | null = null;

function getStoragePath(channel: Channel): string {
  const home = getCodeThonHome();
  const channelDir = path.join(home, channel);
  fs.mkdirSync(channelDir, { recursive: true });
  return path.join(channelDir, 'ct.json');
}

export function getChannel(): Channel {
  return (process.env.CODETHON_CHANNEL as Channel) ?? 'default';
}

function loadStorage(channel: Channel): StorageData {
  const filePath = getStoragePath(channel);
  if (fs.existsSync(filePath)) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as StorageData;
    } catch {
      // Corrupt file - start fresh
    }
  }
  return { sessions: {}, messages: {}, events: {}, snapshots: {} };
}

function saveStorage(channel: Channel, data: StorageData): void {
  const filePath = getStoragePath(channel);
  writeFileAtomic(filePath, JSON.stringify(data, null, 2));
}

function getStorage(channel?: Channel): StorageData {
  const ch = channel ?? getChannel();
  if (storageData && channelInstance === ch) {
    return storageData;
  }
  if (storageData && channelInstance !== ch) {
    // Persist previous channel's data before switching
    saveStorage(channelInstance!, storageData);
    storageData = null;
    channelInstance = null;
  }
  storageData = loadStorage(ch);
  channelInstance = ch;
  return storageData;
}

export function getDatabase(channel?: Channel): StorageData {
  return getStorage(channel);
}

export function closeDatabase(): void {
  if (storageData && channelInstance) {
    saveStorage(channelInstance, storageData);
  }
  storageData = null;
  channelInstance = null;
}

export function initializeDatabase(channel?: Channel): void {
  const db = getStorage(channel);
  // Ensure all tables exist (they're initialized as empty objects in loadStorage)
  if (!db.sessions) db.sessions = {};
  if (!db.messages) db.messages = {};
  if (!db.events) db.events = {};
  if (!db.snapshots) db.snapshots = {};
}

/** Session operations */

export function createSession(session: SessionRow): void {
  const db = getStorage();
  db.sessions[session.sessionId] = session;
  saveStorage(channelInstance!, storageData!);
}

export function getSession(sessionId: string): SessionRow | null {
  const db = getStorage();
  return db.sessions[sessionId] ?? null;
}

export function listSessions(projectKey?: string, limit = 50): SessionRow[] {
  const db = getStorage();
  const all = Object.values(db.sessions);
  let filtered = all;
  if (projectKey) {
    filtered = filtered.filter((s) => s.projectKey === projectKey);
  }
  filtered.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  return filtered.slice(0, limit);
}

export function updateSession(sessionId: string, updates: Partial<SessionRow>): void {
  const db = getStorage();
  const existing = db.sessions[sessionId];
  if (!existing) return;
  db.sessions[sessionId] = { ...existing, ...updates };
  saveStorage(channelInstance!, storageData!);
}

export function deleteSession(sessionId: string): void {
  const db = getStorage();
  delete db.sessions[sessionId];
  delete db.messages[sessionId];
  delete db.events[sessionId];
  delete db.snapshots[sessionId];
  saveStorage(channelInstance!, storageData!);
}

/** Message operations */

export function createMessage(message: MessageRow): void {
  const db = getStorage();
  if (!db.messages[message.sessionId]) {
    db.messages[message.sessionId] = [];
  }
  db.messages[message.sessionId].push(message);
  saveStorage(channelInstance!, storageData!);
}

export function listMessages(sessionId: string): MessageRow[] {
  const db = getStorage();
  return (db.messages[sessionId] ?? []).slice().sort((a, b) => a.seq - b.seq);
}

/** Event operations */

export function createEvent(event: EventRow): void {
  const db = getStorage();
  if (!db.events[event.sessionId]) {
    db.events[event.sessionId] = [];
  }
  db.events[event.sessionId].push(event);
  saveStorage(channelInstance!, storageData!);
}

export function listEvents(sessionId: string): EventRow[] {
  const db = getStorage();
  return (db.events[sessionId] ?? []).slice().sort((a, b) => a.seq - b.seq);
}

/** Snapshot operations */

export function createSnapshot(snapshot: SnapshotRow): void {
  const db = getStorage();
  if (!db.snapshots[snapshot.sessionId]) {
    db.snapshots[snapshot.sessionId] = [];
  }
  db.snapshots[snapshot.sessionId].push(snapshot);
  saveStorage(channelInstance!, storageData!);
}

export function listSnapshots(sessionId: string): SnapshotRow[] {
  const db = getStorage();
  return (db.snapshots[sessionId] ?? []).slice().sort((a, b) => a.seq - b.seq);
}

export function getSnapshot(snapshotId: string): SnapshotRow | null {
  const db = getStorage();
  for (const snapshots of Object.values(db.snapshots)) {
    const found = snapshots.find((s) => s.snapshotId === snapshotId);
    if (found) return found;
  }
  return null;
}

export function deleteSnapshot(snapshotId: string): void {
  const db = getStorage();
  for (const sessionId of Object.keys(db.snapshots)) {
    const idx = db.snapshots[sessionId].findIndex((s) => s.snapshotId === snapshotId);
    if (idx >= 0) {
      db.snapshots[sessionId].splice(idx, 1);
      saveStorage(channelInstance!, storageData!);
      return;
    }
  }
}
