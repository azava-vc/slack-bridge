import { writeFile, mkdir, rm } from "fs/promises";
import { join, basename } from "path";
import { loadConfig } from "./config.js";
import { SlackBot, SlackFile } from "./slack-bot.js";
import { SessionManager, ManagedSession } from "./session-manager.js";
import { chunkMessage } from "./message-chunker.js";

async function main() {
  const config = loadConfig();

  const slackBot = new SlackBot({
    botToken: config.slackBotToken,
    appToken: config.slackAppToken,
    channelId: config.slackChannelId,
  });

  const sessionManager = new SessionManager({
    workingDirectory: config.workingDirectory,
    claudeOptions: {
      workingDirectory: config.workingDirectory,
      allowedTools: config.allowedTools,
      model: config.claudeModel,
      permissionMode: config.permissionMode,
      maxBudgetUsd: config.maxBudgetUsd,
      systemPrompt: config.systemPrompt,
    },
    maxConcurrent: config.maxConcurrent,
    ttlHours: config.sessionTtlHours,
  });

  await sessionManager.initialize();

  // --- Reaction handling ---
  slackBot.onReaction(async (messageTs, emoji, _userId) => {
    if (emoji !== "x") return;

    // The reaction might be on any message in the thread.
    // Try to resolve the thread_ts.
    let threadTs = messageTs;
    if (sessionManager.isKnownThread(messageTs)) {
      threadTs = messageTs;
    } else {
      // Might be a reaction on a reply — look up the parent thread
      const parent = await slackBot.getThreadTs(messageTs);
      if (parent && sessionManager.isKnownThread(parent)) {
        threadTs = parent;
      } else {
        return; // Not our thread
      }
    }

    await sessionManager.killSession(threadTs);
    await slackBot.addReaction(threadTs, "skull");
    await slackBot.postThreadReply(threadTs, "_Session killed._");
    console.error(`[bridge] session killed via :x: reaction, thread=${threadTs}`);
  });

  // --- Message handling ---
  slackBot.onMessage(async ({ text, files, threadTs, messageTs, userId }) => {
    // Determine which thread this belongs to
    if (threadTs) {
      // This is a reply in an existing thread
      const session = sessionManager.getSession(threadTs);
      if (!session) {
        console.error(`[bridge] ignoring thread reply for unknown thread=${threadTs}`);
        return;
      }
      if (session.entry.status === "dead") {
        await slackBot.postThreadReply(threadTs, "_This session has been killed._");
        return;
      }
      await handleMessage(session, threadTs, text, files, userId);
    } else {
      // Top-level message — start a new session in a new thread
      if (!sessionManager.canStartNew()) {
        await slackBot.postMessage("_Too many active sessions. Please wait for one to finish._");
        return;
      }
      // The user's message ts becomes the thread_ts for this session
      const session = await sessionManager.createSession(messageTs);
      await handleMessage(session, messageTs, text, files, userId);
    }
  });

  async function handleMessage(
    session: ManagedSession,
    threadTs: string,
    text: string,
    files: SlackFile[],
    userId: string
  ) {
    const { claude, log } = session;

    // If already processing, queue the message
    if (claude.isProcessing()) {
      session.queue.push({ text, files: [] });
      await slackBot.postThreadReply(threadTs, "_Queued — waiting for current task to finish._");
      console.error(`[bridge] queued message in thread=${threadTs}, queue size=${session.queue.length}`);
      return;
    }

    await processMessage(session, threadTs, text, files, userId);

    // Process any queued messages
    while (session.queue.length > 0 && session.entry.status !== "dead") {
      const next = session.queue.shift()!;
      await processMessage(session, threadTs, next.text, [], userId);
    }
  }

  async function processMessage(
    session: ManagedSession,
    threadTs: string,
    text: string,
    files: SlackFile[],
    userId: string
  ) {
    const { claude, log } = session;
    let statusTs: string | null = null;
    let accumulatedText = "";
    const recentActivity: string[] = [];

    function pushActivity(line: string) {
      recentActivity.push(line);
      if (recentActivity.length > 5) recentActivity.shift();
    }

    function buildStatus(): string {
      if (recentActivity.length === 0) return "_Working..._";
      const lines = recentActivity.map((l) => `> ${l}`).join("\n");
      return `_Working..._\n${lines}`;
    }

    // Post initial status in thread
    statusTs = await slackBot.postThreadReply(threadTs, "_Working..._");
    await slackBot.addReaction(threadTs, "eyes");
    await sessionManager.markProcessing(threadTs);
    await log.logSessionStart(text);

    // Download any attached files
    const downloadedPaths: string[] = [];
    if (files.length > 0) {
      const uploadDir = join(config.workingDirectory, ".slack-uploads");
      await mkdir(uploadDir, { recursive: true });

      for (const file of files) {
        const url = file.url_private_download || file.url_private;
        if (!url) continue;
        try {
          const data = await slackBot.downloadFile(url);
          const destPath = join(uploadDir, basename(file.name));
          await writeFile(destPath, data);
          downloadedPaths.push(destPath);
        } catch (err) {
          console.error(`[bridge] failed to download ${file.name}:`, err);
        }
      }

      if (downloadedPaths.length > 0) {
        const fileList = downloadedPaths.map((p) => `- ${p}`).join("\n");
        text = `${text}\n\nAttached files have been saved to disk:\n${fileList}`.trim();
      }
    }

    // Wire up event handlers
    let resultInfo: { costUsd: number; durationMs: number; numTurns: number } | null = null;

    const onResult = (...args: unknown[]) => {
      const result = args[0] as { costUsd: number; durationMs: number; numTurns: number };
      resultInfo = result;
    };

    claude.on("result", onResult);

    const onAssistantMessage = (msgText: string) => {
      accumulatedText = msgText;
      log.logAssistantText(msgText).catch(() => {});

      // Show a short preview of what the assistant said
      const preview = msgText.length > 80 ? msgText.slice(0, 80) + "…" : msgText;
      pushActivity(`💬 ${preview}`);
      if (statusTs) slackBot.queueUpdate(statusTs, buildStatus());
    };

    const onToolUse = (tool: { name: string; input: unknown }) => {
      log.logToolUse(tool.name, tool.input).catch(() => {});

      // Build a concise description of the tool use
      let detail = tool.name;
      if (tool.input && typeof tool.input === "object") {
        const inp = tool.input as Record<string, unknown>;
        if (inp.file_path) detail += ` ${inp.file_path}`;
        else if (inp.command) detail += ` ${String(inp.command).slice(0, 60)}`;
        else if (inp.pattern) detail += ` ${inp.pattern}`;
      }
      pushActivity(`🔧 ${detail}`);
      if (statusTs) slackBot.queueUpdate(statusTs, buildStatus());
    };

    claude.on("assistant_message", onAssistantMessage);
    claude.on("tool_use", onToolUse);

    try {
      await claude.sendMessage(text);

      claude.off("assistant_message", onAssistantMessage);
      claude.off("tool_use", onToolUse);
      claude.off("result", onResult);

      // Log result info if captured
      const ri = resultInfo as { costUsd: number; durationMs: number; numTurns: number } | null;
      if (ri) {
        await log.logResult(ri.costUsd, ri.durationMs, ri.numTurns);
      }

      const finalText = accumulatedText || "_No response._";
      const chunks = chunkMessage(finalText);

      // Update the status message with the final response (first chunk)
      if (statusTs) {
        await slackBot.flushAndUpdate(statusTs, chunks[0]);
      }

      // Post additional chunks as separate thread replies
      for (let i = 1; i < chunks.length; i++) {
        await slackBot.postThreadReply(threadTs, chunks[i]);
      }

      // Swap reactions: eyes → checkmark
      await slackBot.removeReaction(threadTs, "eyes");
      await slackBot.addReaction(threadTs, "white_check_mark");

      // Upload the activity log as a snippet in the thread
      await slackBot.uploadLogToThread(threadTs, log.getPath());

    } catch (error) {
      claude.off("assistant_message", onAssistantMessage);
      claude.off("tool_use", onToolUse);
      claude.off("result", onResult);

      const errorMsg = error instanceof Error ? error.message : String(error);
      await log.logError(errorMsg);

      if (statusTs) {
        await slackBot.flushAndUpdate(statusTs, `*Error:* ${errorMsg}`);
      }

      await slackBot.removeReaction(threadTs, "eyes");
      await slackBot.addReaction(threadTs, "warning");
    } finally {
      await sessionManager.markIdle(threadTs);

      // Clean up downloaded files
      for (const p of downloadedPaths) {
        rm(p, { force: true }).catch(() => {});
      }
    }
  }

  // Graceful shutdown
  const shutdown = () => {
    console.log("Shutting down...");
    sessionManager.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await slackBot.start();
  console.log("Slack-Claude bridge is running.");
  console.log(`  Channel: ${config.slackChannelId}`);
  console.log(`  Working directory: ${config.workingDirectory}`);
  console.log(`  Max concurrent sessions: ${config.maxConcurrent}`);
  console.log(`  Session TTL: ${config.sessionTtlHours}h`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
