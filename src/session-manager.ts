import { readFile, writeFile, mkdir } from "fs/promises";
import { join } from "path";
import { ClaudeSession, ClaudeSessionOptions } from "./claude-session.js";
import { ActivityLog } from "./activity-log.js";

export interface SessionEntry {
  sessionId: string | null;
  threadTs: string;
  createdAt: string;
  lastActivity: string;
  status: "idle" | "processing" | "dead";
}

interface PersistedData {
  sessions: Record<string, SessionEntry>;
}

export interface ManagedSession {
  claude: ClaudeSession;
  log: ActivityLog;
  entry: SessionEntry;
  /** Queued messages waiting for current processing to finish */
  queue: Array<{ text: string; files: string[] }>;
}

export class SessionManager {
  private sessions = new Map<string, ManagedSession>();
  private persistPath: string;
  private logsDir: string;
  private claudeOptions: ClaudeSessionOptions;
  private maxConcurrent: number;
  private ttlMs: number;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: {
    workingDirectory: string;
    claudeOptions: ClaudeSessionOptions;
    maxConcurrent?: number;
    ttlHours?: number;
  }) {
    const bridgeDir = join(options.workingDirectory, ".slack-bridge");
    this.persistPath = join(bridgeDir, "sessions.json");
    this.logsDir = join(bridgeDir, "logs");
    this.claudeOptions = options.claudeOptions;
    this.maxConcurrent = options.maxConcurrent || 5;
    this.ttlMs = (options.ttlHours || 48) * 60 * 60 * 1000;
  }

  async initialize(): Promise<void> {
    await mkdir(this.logsDir, { recursive: true });
    await this.loadPersistedSessions();
    this.startCleanupTimer();
  }

  private async loadPersistedSessions(): Promise<void> {
    try {
      const raw = await readFile(this.persistPath, "utf-8");
      const data: PersistedData = JSON.parse(raw);
      for (const [threadTs, entry] of Object.entries(data.sessions)) {
        if (entry.status === "dead") continue;
        // Restore session with its persisted Claude session ID
        const claude = new ClaudeSession(this.claudeOptions);
        if (entry.sessionId) {
          claude.setSessionId(entry.sessionId);
        }
        entry.status = "idle";
        const log = new ActivityLog(this.logsDir, threadTs);
        this.sessions.set(threadTs, { claude, log, entry, queue: [] });
      }
      console.error(`[sessions] restored ${this.sessions.size} session(s) from disk`);
    } catch {
      // No persisted sessions or invalid file — start fresh
      console.error("[sessions] no persisted sessions found, starting fresh");
    }
  }

  private async persist(): Promise<void> {
    const data: PersistedData = { sessions: {} };
    for (const [threadTs, managed] of this.sessions) {
      data.sessions[threadTs] = {
        ...managed.entry,
        sessionId: managed.claude.getSessionId(),
      };
    }
    try {
      await mkdir(join(this.persistPath, ".."), { recursive: true });
      await writeFile(this.persistPath, JSON.stringify(data, null, 2));
    } catch (err) {
      console.error("[sessions] failed to persist:", err);
    }
  }

  getSession(threadTs: string): ManagedSession | undefined {
    return this.sessions.get(threadTs);
  }

  isKnownThread(threadTs: string): boolean {
    return this.sessions.has(threadTs);
  }

  getActiveCount(): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.entry.status === "processing") count++;
    }
    return count;
  }

  canStartNew(): boolean {
    return this.getActiveCount() < this.maxConcurrent;
  }

  async createSession(threadTs: string): Promise<ManagedSession> {
    const claude = new ClaudeSession(this.claudeOptions);
    const log = new ActivityLog(this.logsDir, threadTs);
    const entry: SessionEntry = {
      sessionId: null,
      threadTs,
      createdAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      status: "idle",
    };
    const managed: ManagedSession = { claude, log, entry, queue: [] };
    this.sessions.set(threadTs, managed);
    await this.persist();
    return managed;
  }

  async markProcessing(threadTs: string): Promise<void> {
    const session = this.sessions.get(threadTs);
    if (session) {
      session.entry.status = "processing";
      session.entry.lastActivity = new Date().toISOString();
      await this.persist();
    }
  }

  async markIdle(threadTs: string): Promise<void> {
    const session = this.sessions.get(threadTs);
    if (session) {
      session.entry.status = "idle";
      session.entry.lastActivity = new Date().toISOString();
      session.entry.sessionId = session.claude.getSessionId();
      await this.persist();
    }
  }

  async killSession(threadTs: string): Promise<void> {
    const session = this.sessions.get(threadTs);
    if (!session) return;
    session.claude.abort();
    session.entry.status = "dead";
    session.queue = [];
    await session.log.logAborted();
    await this.persist();
    console.error(`[sessions] killed session thread=${threadTs}`);
  }

  async abortSession(threadTs: string): Promise<boolean> {
    const session = this.sessions.get(threadTs);
    if (!session) return false;
    if (session.claude.isProcessing()) {
      session.claude.abort();
      session.entry.status = "idle";
      await session.log.logAborted();
      await this.persist();
      return true;
    }
    return false;
  }

  private startCleanupTimer(): void {
    // Check every hour for expired sessions
    this.cleanupTimer = setInterval(() => this.cleanup(), 60 * 60 * 1000);
  }

  private async cleanup(): Promise<void> {
    const now = Date.now();
    let cleaned = 0;
    for (const [threadTs, managed] of this.sessions) {
      const lastActivity = new Date(managed.entry.lastActivity).getTime();
      if (now - lastActivity > this.ttlMs) {
        managed.claude.abort();
        managed.entry.status = "dead";
        this.sessions.delete(threadTs);
        cleaned++;
      }
    }
    if (cleaned > 0) {
      console.error(`[sessions] cleaned up ${cleaned} expired session(s)`);
      await this.persist();
    }
  }

  shutdown(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    for (const managed of this.sessions.values()) {
      managed.claude.abort();
    }
  }
}
