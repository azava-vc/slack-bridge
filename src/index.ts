import { writeFile, mkdir, rm } from "fs/promises";
import { join } from "path";
import { loadConfig } from "./config.js";
import { SlackBot, SlackFile } from "./slack-bot.js";
import { ClaudeSession } from "./claude-session.js";
import { chunkMessage } from "./message-chunker.js";

async function main() {
  const config = loadConfig();

  const slackBot = new SlackBot({
    botToken: config.slackBotToken,
    appToken: config.slackAppToken,
    channelId: config.slackChannelId,
  });

  const claude = new ClaudeSession({
    workingDirectory: config.workingDirectory,
    allowedTools: config.allowedTools,
    model: config.claudeModel,
    permissionMode: config.permissionMode,
    maxBudgetUsd: config.maxBudgetUsd,
    systemPrompt: config.systemPrompt,
  });

  // Track the active response placeholder so /abort can update it
  let activeResponseTs: string | null = null;

  slackBot.onMessage(({ text, files }) => {
    console.error(`[bridge] received message: "${text.slice(0, 100)}" files=${files.length}`);
    const trimmed = text.trim().toLowerCase();

    // Commands are handled synchronously so they're never blocked
    if (trimmed === "!reset") {
      claude.resetSession();
      activeResponseTs = null;
      slackBot.postMessage("Session reset. Starting fresh conversation.");
      return;
    }

    if (trimmed === "!status") {
      const sessionId = claude.getSessionId();
      const status = claude.isProcessing() ? "Processing..." : "Idle";
      slackBot.postMessage(
        `*Status:* ${status}\n*Session:* \`${sessionId || "none"}\``
      );
      return;
    }

    if (trimmed === "!abort") {
      const wasProcessing = claude.isProcessing();
      claude.abort();
      if (wasProcessing && activeResponseTs) {
        slackBot.flushAndUpdate(activeResponseTs, "_Aborted._").catch(() => {});
        activeResponseTs = null;
      }
      slackBot.postMessage("Aborted current operation.");
      return;
    }

    if (claude.isProcessing()) {
      console.error(`[bridge] auto-aborting previous message for new input`);
      claude.abort();
      if (activeResponseTs) {
        slackBot.flushAndUpdate(activeResponseTs, "_Interrupted._").catch(() => {});
        activeResponseTs = null;
      }
      setTimeout(() => {
        handleClaudeMessage(text, files).catch((err) => {
          console.error("[bridge] unhandled error in handleClaudeMessage:", err);
        });
      }, 500);
      return;
    }

    handleClaudeMessage(text, files).catch((err) => {
      console.error("[bridge] unhandled error in handleClaudeMessage:", err);
    });
  });

  async function handleClaudeMessage(text: string, files: SlackFile[]) {
    let responseTs: string | null = null;
    let accumulatedText = "";
    let lastPostedText = "";

    if (config.streamToSlack) {
      responseTs = await slackBot.postMessage("_Thinking..._");
      activeResponseTs = responseTs;
      console.error(`[bridge] posted placeholder ts=${responseTs}`);
    }

    // Download any attached files to the working directory
    const downloadedPaths: string[] = [];
    if (files.length > 0) {
      const uploadDir = join(config.workingDirectory, ".slack-uploads");
      await mkdir(uploadDir, { recursive: true });

      for (const file of files) {
        const url = file.url_private_download || file.url_private;
        if (!url) {
          console.error(`[bridge] file ${file.name}: no download URL`);
          continue;
        }
        try {
          console.error(`[bridge] downloading file: ${file.name}`);
          const data = await slackBot.downloadFile(url);
          const destPath = join(uploadDir, file.name);
          await writeFile(destPath, data);
          downloadedPaths.push(destPath);
          console.error(`[bridge] saved file: ${destPath}`);
        } catch (err) {
          console.error(`[bridge] failed to download ${file.name}:`, err);
        }
      }

      if (downloadedPaths.length > 0) {
        const fileList = downloadedPaths.map((p) => `- ${p}`).join("\n");
        text = `${text}\n\nAttached files have been saved to disk:\n${fileList}`.trim();
      }
    }

    const onAssistantMessage = (msgText: string) => {
      accumulatedText = msgText;

      if (!responseTs) return;

      // Update the top-level message with latest content
      const preview =
        accumulatedText.length > 3800
          ? accumulatedText.slice(0, 3800) + "\n\n_...still generating..._"
          : accumulatedText;
      slackBot.queueUpdate(responseTs, preview);

      // Post each new assistant message as a thread reply
      if (msgText && msgText !== lastPostedText) {
        lastPostedText = msgText;
        const threadChunks = chunkMessage(msgText);
        for (const chunk of threadChunks) {
          slackBot.postThreadReply(responseTs, chunk).catch(() => {});
        }
      }
    };

    const onToolUse = (tool: { name: string; input: unknown }) => {
      if (responseTs) {
        slackBot.postThreadReply(responseTs, `_Using ${tool.name}..._`).catch(() => {});
        if (!accumulatedText) {
          slackBot.queueUpdate(responseTs, `_Using ${tool.name}..._`);
        }
      }
    };

    claude.on("assistant_message", onAssistantMessage);
    claude.on("tool_use", onToolUse);

    try {
      await claude.sendMessage(text);

      claude.off("assistant_message", onAssistantMessage);
      claude.off("tool_use", onToolUse);

      const finalText = accumulatedText || "_No response._";
      console.error(`[bridge] claude finished. accumulatedText=${accumulatedText.length} chars`);
      const chunks = chunkMessage(finalText);
      console.error(`[bridge] chunked into ${chunks.length} message(s)`);

      if (responseTs && chunks.length === 1) {
        await slackBot.flushAndUpdate(responseTs, chunks[0]);
      } else if (responseTs) {
        await slackBot.flushAndUpdate(responseTs, chunks[0]);
        for (let i = 1; i < chunks.length; i++) {
          await slackBot.postMessage(chunks[i]);
        }
      } else {
        for (const chunk of chunks) {
          await slackBot.postMessage(chunk);
        }
      }
    } catch (error) {
      claude.off("assistant_message", onAssistantMessage);
      claude.off("tool_use", onToolUse);

      const errorMsg =
        error instanceof Error ? error.message : String(error);
      const errorText = `*Error:* ${errorMsg}`;

      if (responseTs) {
        await slackBot.flushAndUpdate(responseTs, errorText);
      } else {
        await slackBot.postMessage(errorText);
      }
    } finally {
      activeResponseTs = null;

      // Clean up downloaded files
      if (downloadedPaths.length > 0) {
        for (const p of downloadedPaths) {
          rm(p, { force: true }).catch(() => {});
        }
        console.error(`[bridge] cleaned up ${downloadedPaths.length} uploaded file(s)`);
      }
    }
  }

  // Graceful shutdown
  const shutdown = () => {
    console.log("Shutting down...");
    claude.abort();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await slackBot.start();
  console.log("Slack-Claude bridge is running.");
  console.log(`  Channel: ${config.slackChannelId}`);
  console.log(`  Working directory: ${config.workingDirectory}`);
  console.log(`  Allowed tools: ${config.allowedTools.join(", ")}`);
  console.log(`  Streaming: ${config.streamToSlack}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
