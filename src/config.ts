import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { z } from "zod";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Load .env file manually
const envPath = join(__dirname, "..", ".env");
try {
  const envContent = readFileSync(envPath, "utf-8");
  for (const line of envContent.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
} catch {
  // .env file not found, rely on environment variables
}

const configSchema = z.object({
  slackBotToken: z.string().min(1, "SLACK_BOT_TOKEN is required"),
  slackAppToken: z.string().min(1, "SLACK_APP_TOKEN is required"),
  slackChannelId: z.string().min(1, "SLACK_CHANNEL_ID is required"),
  workingDirectory: z.string().min(1),
  allowedTools: z.array(z.string()),
  claudeModel: z.string().optional(),
  permissionMode: z.string().optional(),
  maxBudgetUsd: z.number().positive().optional(),
  systemPrompt: z.string().optional(),
  streamToSlack: z.boolean(),
  maxConcurrent: z.number().int().positive(),
  sessionTtlHours: z.number().positive(),
});

export type BridgeConfig = z.infer<typeof configSchema>;

export function loadConfig(): BridgeConfig {
  const allowedToolsRaw = process.env.CLAUDE_ALLOWED_TOOLS?.trim();
  const allowedTools = allowedToolsRaw
    ? allowedToolsRaw.split(/\s+/)
    : ["Read", "Glob", "Grep", "Edit", "Write", "Bash", "WebSearch", "WebFetch"];

  const config = configSchema.parse({
    slackBotToken: process.env.SLACK_BOT_TOKEN,
    slackAppToken: process.env.SLACK_APP_TOKEN,
    slackChannelId: process.env.SLACK_CHANNEL_ID,
    workingDirectory: process.env.CLAUDE_WORKING_DIR || process.env.HOME || "/tmp",
    allowedTools,
    claudeModel: process.env.CLAUDE_MODEL || undefined,
    permissionMode: process.env.CLAUDE_PERMISSION_MODE || undefined,
    maxBudgetUsd: process.env.CLAUDE_MAX_BUDGET_USD
      ? parseFloat(process.env.CLAUDE_MAX_BUDGET_USD)
      : undefined,
    systemPrompt: process.env.CLAUDE_SYSTEM_PROMPT || undefined,
    streamToSlack: process.env.BRIDGE_STREAM !== "false",
    maxConcurrent: process.env.BRIDGE_MAX_CONCURRENT
      ? parseInt(process.env.BRIDGE_MAX_CONCURRENT, 10)
      : 5,
    sessionTtlHours: process.env.BRIDGE_SESSION_TTL_HOURS
      ? parseFloat(process.env.BRIDGE_SESSION_TTL_HOURS)
      : 48,
  });

  return config;
}
