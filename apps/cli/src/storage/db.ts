import path from 'path';
import fs from 'fs';
import { getCodeThonHome } from '../utils/home';

declare module 'node:sqlite' {
  export class Database {
    constructor(filename: string, options?: { readonly?: boolean; mode?: number });
    pragma(sql: string, params?: unknown): unknown;
    prepare(sql: string): {
      run(params?: unknown): { changes: number; lastInsertRowid: number };
      get(params?: unknown): unknown;
      all(params?: unknown): unknown[];
    };
    exec(sql: string): void;
    close(): void;
  }
}
import { Database } from 'node:sqlite';

/**
 * SQLite storage layer (#330).
 *
 * Single SQLite database per channel: CODETHON_HOME/<channel>/ct.db
 * Channels default to 'default'; CODETHON_CHANNEL env var overrides.
 *
 * Tables:
 *   sessions       - session metadata
 *   messages       - individual messages within sessions
 *   events         - execution events (tool calls, status changes, etc.)
 *   snapshots      - filesystem snapshots for undo/redo
 *
 * All tables use WAL mode for concurrent read/write safety.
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
  content: string;
  createdAt: string;
}

let dbInstance: Database | null = null;
let channelInstance: Channel | null = null;

function getDbPath(channel: Channel): string {
  const home = getCodeThonHome();
  const channelDir = path.join(home, channel);
  fs.mkdirSync(channelDir, { recursive: true });
  return path.join(channelDir, 'ct.db');
}

export function getChannel(): Channel {
  return (process.env.CODETHON_CHANNEL as Channel) ?? 'default';
}

export function getDatabase(channel?: Channel): Database {
  const ch = channel ?? getChannel();
  if (dbInstance && channelInstance === ch) {
    return dbInstance;
  }
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
    channelInstance = null;
  }
  const dbPath = getDbPath(ch);
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  dbInstance = db;
  channelInstance = ch;
  return db;
}

export function closeDatabase(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
    channelInstance = null;
  }
}

export function initializeDatabase(channel?: Channel): void {
  const db = getDatabase(channel);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      sessionId TEXT PRIMARY KEY,
      projectKey TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'execute',
      title TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      lastSeq INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS messages (
      messageId TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
      content TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      FOREIGN KEY (sessionId) REFERENCES sessions(sessionId) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS events (
      eventId TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      FOREIGN KEY (sessionId) REFERENCES sessions(sessionId) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      snapshotId TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      seq INTEGER NOT NULL,
      filePath TEXT NOT NULL,
      content TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      FOREIGN KEY (sessionId) REFERENCES sessions(sessionId) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(sessionId, seq);
    CREATE INDEX IF NOT EXISTS idx_events_session ON events(sessionId, seq);
    CREATE INDEX IF NOT EXISTS idx_snapshots_session ON snapshots(sessionId, seq);
    CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(projectKey, updatedAt);
  `);
}

/** Session operations */

export function createSession(session: SessionRow): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO sessions (sessionId, projectKey, kind, title, status, createdAt, updatedAt, lastSeq)
     VALUES (@sessionId, @projectKey, @kind, @title, @status, @createdAt, @updatedAt, @lastSeq)`,
  ).run(session);
}

export function getSession(sessionId: string): SessionRow | null {
  const db = getDatabase();
  return db.prepare('SELECT * FROM sessions WHERE sessionId = @sessionId').get(sessionId) as SessionRow | null;
}

export function listSessions(projectKey?: string, limit = 50): SessionRow[] {
  const db = getDatabase();
  if (projectKey) {
    return db
      .prepare(`SELECT * FROM sessions WHERE projectKey = @projectKey ORDER BY updatedAt DESC LIMIT @limit`)
      .all({ projectKey, limit }) as SessionRow[];
  }
  return db.prepare(`SELECT * FROM sessions ORDER BY updatedAt DESC LIMIT @limit`).all({ limit }) as SessionRow[];
}

export function updateSession(sessionId: string, updates: Partial<SessionRow>): void {
  const db = getDatabase();
  const fields: string[] = [];
  const values: Record<string, unknown> = {};
  if (updates.status !== undefined) {
    fields.push('status = @status');
    values.status = updates.status;
  }
  if (updates.title !== undefined) {
    fields.push('title = @title');
    values.title = updates.title;
  }
  if (updates.lastSeq !== undefined) {
    fields.push('lastSeq = @lastSeq');
    values.lastSeq = updates.lastSeq;
  }
  fields.push('updatedAt = @updatedAt');
  values.updatedAt = new Date().toISOString();
  values.sessionId = sessionId;
  db.prepare(`UPDATE sessions SET ${fields.join(', ')} WHERE sessionId = @sessionId`).run(values);
}

export function deleteSession(sessionId: string): void {
  const db = getDatabase();
  db.prepare('DELETE FROM sessions WHERE sessionId = @sessionId').run(sessionId);
}

/** Message operations */

export function createMessage(message: MessageRow): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO messages (messageId, sessionId, seq, role, content, createdAt)
     VALUES (@messageId, @sessionId, @seq, @role, @content, @createdAt)`,
  ).run(message);
}

export function listMessages(sessionId: string): MessageRow[] {
  const db = getDatabase();
  return db
    .prepare('SELECT * FROM messages WHERE sessionId = @sessionId ORDER BY seq ASC')
    .all(sessionId) as MessageRow[];
}

/** Event operations */

export function createEvent(event: EventRow): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO events (eventId, sessionId, seq, type, data, timestamp)
     VALUES (@eventId, @sessionId, @seq, @type, @data, @timestamp)`,
  ).run(event);
}

export function listEvents(sessionId: string): EventRow[] {
  const db = getDatabase();
  return db.prepare('SELECT * FROM events WHERE sessionId = @sessionId ORDER BY seq ASC').all(sessionId) as EventRow[];
}

/** Snapshot operations */

export function createSnapshot(snapshot: SnapshotRow): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO snapshots (snapshotId, sessionId, seq, filePath, content, createdAt)
     VALUES (@snapshotId, @sessionId, @seq, @filePath, @content, @createdAt)`,
  ).run(snapshot);
}

export function listSnapshots(sessionId: string): SnapshotRow[] {
  const db = getDatabase();
  return db
    .prepare('SELECT * FROM snapshots WHERE sessionId = @sessionId ORDER BY seq ASC')
    .all(sessionId) as SnapshotRow[];
}

export function getSnapshot(snapshotId: string): SnapshotRow | null {
  const db = getDatabase();
  return db.prepare('SELECT * FROM snapshots WHERE snapshotId = @snapshotId').get(snapshotId) as SnapshotRow | null;
}

export function deleteSnapshot(snapshotId: string): void {
  const db = getDatabase();
  db.prepare('DELETE FROM snapshots WHERE snapshotId = @snapshotId').run(snapshotId);
}
