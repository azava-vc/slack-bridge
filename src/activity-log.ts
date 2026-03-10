import { appendFile, mkdir, writeFile } from "fs/promises";
import { join, dirname } from "path";

export class ActivityLog {
  private logPath: string;
  private initialized = false;

  constructor(logsDir: string, threadTs: string) {
    // Use thread_ts as filename (replace dots for filesystem safety)
    const safeName = threadTs.replace(/\./g, "_");
    this.logPath = join(logsDir, `${safeName}.log`);
  }

  getPath(): string {
    return this.logPath;
  }

  private timestamp(): string {
    return new Date().toLocaleTimeString("en-GB", { hour12: false });
  }

  private async ensureDir(): Promise<void> {
    if (this.initialized) return;
    await mkdir(dirname(this.logPath), { recursive: true });
    this.initialized = true;
  }

  async write(label: string, detail: string): Promise<void> {
    await this.ensureDir();
    const line = `[${this.timestamp()}] ${label}: ${detail}\n`;
    await appendFile(this.logPath, line);
  }

  async logSessionStart(userMessage: string): Promise<void> {
    await this.ensureDir();
    const header = `=== Session started at ${new Date().toISOString()} ===\n`;
    await writeFile(this.logPath, header);
    await this.write("User", userMessage.slice(0, 500));
  }

  async logToolUse(toolName: string, input?: unknown): Promise<void> {
    let detail = toolName;
    if (input && typeof input === "object") {
      // Extract key info from common tool inputs
      const inp = input as Record<string, unknown>;
      if (inp.file_path) detail += ` ${inp.file_path}`;
      else if (inp.command) detail += ` ${String(inp.command).slice(0, 120)}`;
      else if (inp.pattern) detail += ` ${inp.pattern}`;
      else if (inp.query) detail += ` ${String(inp.query).slice(0, 120)}`;
    }
    await this.write("Tool", detail);
  }

  async logAssistantText(text: string): Promise<void> {
    // Log a truncated preview of assistant output
    const preview = text.length > 300 ? text.slice(0, 300) + "..." : text;
    await this.write("Assistant", preview);
  }

  async logResult(costUsd: number, durationMs: number, numTurns: number): Promise<void> {
    const secs = (durationMs / 1000).toFixed(1);
    await this.write("Result", `completed in ${secs}s, ${numTurns} turns, cost $${costUsd.toFixed(4)}`);
  }

  async logError(error: string): Promise<void> {
    await this.write("Error", error);
  }

  async logAborted(): Promise<void> {
    await this.write("System", "Session aborted by user");
  }
}
