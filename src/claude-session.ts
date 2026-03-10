import { spawn, ChildProcess } from "child_process";
import { EventEmitter } from "events";

export interface ClaudeSessionOptions {
  workingDirectory: string;
  allowedTools: string[];
  model?: string;
  permissionMode?: string;
  maxBudgetUsd?: number;
  systemPrompt?: string;
}

export interface ClaudeSessionEvents {
  text_delta: (text: string) => void;
  tool_use: (tool: { name: string; input: unknown }) => void;
  assistant_message: (text: string) => void;
  result: (result: {
    text: string;
    sessionId: string;
    costUsd: number;
    numTurns: number;
    durationMs: number;
  }) => void;
  error: (error: string) => void;
}

export class ClaudeSession extends EventEmitter {
  private sessionId: string | null = null;
  private activeProcess: ChildProcess | null = null;
  private options: ClaudeSessionOptions;

  constructor(options: ClaudeSessionOptions) {
    super();
    this.options = options;
  }

  async sendMessage(userMessage: string): Promise<void> {
    if (this.activeProcess) {
      throw new Error("Claude is still processing the previous message");
    }

    const args = [
      "-p",
      userMessage,
      "--output-format",
      "stream-json",
      "--verbose",
    ];

    if (this.sessionId) {
      args.push("--resume", this.sessionId);
    }

    for (const tool of this.options.allowedTools) {
      args.push("--allowedTools", tool);
    }

    if (this.options.model) {
      args.push("--model", this.options.model);
    }

    if (this.options.permissionMode) {
      args.push("--permission-mode", this.options.permissionMode);
    }

    if (this.options.maxBudgetUsd) {
      args.push("--max-turns", "50");
    }

    if (this.options.systemPrompt) {
      args.push("--append-system-prompt", this.options.systemPrompt);
    }

    console.error(`[claude] spawning: claude ${args.join(" ")}`);
    console.error(`[claude] cwd: ${this.options.workingDirectory}`);

    const child = spawn("claude", args, {
      cwd: this.options.workingDirectory,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    this.activeProcess = child;
    console.error(`[claude] process started, pid=${child.pid}`);

    // Close stdin so claude -p doesn't wait for input
    child.stdin.end();

    let buffer = "";
    let stderrBuffer = "";

    child.stdout.on("data", (chunk: Buffer) => {
      const raw = chunk.toString();
      console.error(`[claude:stdout] ${raw.length} bytes`);
      buffer += raw;
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line);
          console.error(`[claude:event] type=${event.type} subtype=${event.subtype || ""}`);
          this.handleStreamEvent(event);
        } catch {
          console.error(`[claude:stdout] non-JSON: ${line.slice(0, 200)}`);
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const raw = chunk.toString();
      console.error(`[claude:stderr] ${raw.trimEnd()}`);
      stderrBuffer += raw;
    });

    return new Promise<void>((resolve, reject) => {
      child.on("close", (code) => {
        console.error(`[claude] process exited, code=${code}`);
        this.activeProcess = null;

        // Process any remaining buffer
        if (buffer.trim()) {
          try {
            const event = JSON.parse(buffer.trim());
            console.error(`[claude:event] (final) type=${event.type}`);
            this.handleStreamEvent(event);
          } catch {
            console.error(`[claude:stdout] (final) non-JSON: ${buffer.slice(0, 200)}`);
          }
        }

        if (code !== 0 && code !== null) {
          const errorMsg = stderrBuffer.trim() || `Claude exited with code ${code}`;
          console.error(`[claude] error exit: ${errorMsg.slice(0, 500)}`);
          this.emit("error", errorMsg);
        }
        resolve();
      });

      child.on("error", (err) => {
        console.error(`[claude] spawn error: ${err.message}`);
        this.activeProcess = null;
        reject(err);
      });
    });
  }

  private handleStreamEvent(event: Record<string, unknown>): void {
    const type = event.type as string;

    switch (type) {
      case "system": {
        if (event.subtype === "init" && event.session_id) {
          this.sessionId = event.session_id as string;
        }
        break;
      }

      case "assistant": {
        const message = event.message as {
          content?: Array<{
            type: string;
            text?: string;
            name?: string;
            input?: unknown;
          }>;
        };
        if (message?.content) {
          const textParts = message.content
            .filter((c) => c.type === "text" && c.text)
            .map((c) => c.text!)
            .join("\n");
          if (textParts) {
            this.emit("assistant_message", textParts);
          }

          for (const c of message.content) {
            if (c.type === "tool_use") {
              this.emit("tool_use", { name: c.name, input: c.input });
            }
          }
        }
        break;
      }

      case "result": {
        this.sessionId = (event.session_id as string) || this.sessionId;
        this.emit("result", {
          text: event.result as string,
          sessionId: event.session_id as string,
          costUsd: (event.total_cost_usd as number) || 0,
          numTurns: (event.num_turns as number) || 0,
          durationMs: (event.duration_ms as number) || 0,
        });
        break;
      }
    }
  }

  abort(): void {
    if (this.activeProcess) {
      this.activeProcess.kill("SIGTERM");
      this.activeProcess = null;
    }
  }

  resetSession(): void {
    this.abort();
    this.sessionId = null;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  setSessionId(id: string): void {
    this.sessionId = id;
  }

  isProcessing(): boolean {
    return this.activeProcess !== null;
  }
}
