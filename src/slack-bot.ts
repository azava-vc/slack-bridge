import App from "@slack/bolt";
import { readFile } from "fs/promises";
import { markdownToSlack } from "./slack-format.js";

export interface SlackBotOptions {
  botToken: string;
  appToken: string;
  channelId: string;
}

export interface SlackFile {
  id: string;
  name: string;
  mimetype: string;
  url_private_download?: string;
  url_private?: string;
}

export interface IncomingMessage {
  text: string;
  files: SlackFile[];
  /** The thread_ts this message belongs to (undefined for top-level messages) */
  threadTs: string | undefined;
  /** The ts of this specific message (used as threadTs for new threads) */
  messageTs: string;
  /** User ID of the sender */
  userId: string;
}

export type MessageHandler = (message: IncomingMessage) => void;
export type ReactionHandler = (threadTs: string, emoji: string, userId: string) => void;

const UPDATE_DEBOUNCE_MS = 2000;

export class SlackBot {
  private app: InstanceType<typeof App.App>;
  private channelId: string;
  private botUserId: string | null = null;
  private botToken: string;

  // Debounced update queue
  private pendingUpdates = new Map<string, string>();
  private updateTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private updateInFlight = new Set<string>();

  constructor(options: SlackBotOptions) {
    this.app = new App.App({
      token: options.botToken,
      appToken: options.appToken,
      socketMode: true,
    });
    this.channelId = options.channelId;
    this.botToken = options.botToken;
  }

  async start(): Promise<void> {
    const authResult = await this.app.client.auth.test();
    this.botUserId = authResult.user_id as string;
    await this.app.start();
  }

  onMessage(handler: MessageHandler): void {
    this.app.event("message", async ({ event }) => {
      const msg = event as unknown as Record<string, unknown>;

      if (msg.channel !== this.channelId) return;
      if (msg.bot_id) return;
      if (msg.subtype && msg.subtype !== "file_share") return;

      const files = ((msg.files as SlackFile[] | undefined) || []).map((f) => ({
        id: f.id,
        name: f.name,
        mimetype: f.mimetype,
        url_private_download: f.url_private_download,
        url_private: f.url_private,
      }));

      if (!msg.text && files.length === 0) return;

      const messageTs = msg.ts as string;
      const threadTs = msg.thread_ts as string | undefined;
      const userId = msg.user as string;

      console.error(
        `[slack] message: ts=${messageTs} thread=${threadTs || "top-level"} ` +
        `text="${((msg.text as string) || "").slice(0, 80)}" files=${files.length}`
      );

      handler({
        text: (msg.text as string) || "",
        files,
        threadTs,
        messageTs,
        userId,
      });
    });
  }

  onReaction(handler: ReactionHandler): void {
    this.app.event("reaction_added", async ({ event }) => {
      const reaction = event as unknown as {
        reaction: string;
        user: string;
        item: { type: string; channel: string; ts: string };
      };

      if (reaction.item.channel !== this.channelId) return;
      if (reaction.item.type !== "message") return;

      console.error(
        `[slack] reaction: :${reaction.reaction}: on ts=${reaction.item.ts} by ${reaction.user}`
      );

      // For reactions on thread replies, we need to find the parent thread.
      // But for top-level messages, the ts IS the thread_ts.
      // We pass the message ts and let the handler figure out the thread.
      handler(reaction.item.ts, reaction.reaction, reaction.user);
    });
  }

  /** Post a top-level message in the channel */
  async postMessage(text: string): Promise<string> {
    const result = await this.app.client.chat.postMessage({
      channel: this.channelId,
      text: markdownToSlack(text),
      mrkdwn: true,
    });
    return result.ts as string;
  }

  /** Post a reply in a thread */
  async postThreadReply(threadTs: string, text: string): Promise<string> {
    const result = await this.app.client.chat.postMessage({
      channel: this.channelId,
      thread_ts: threadTs,
      text: markdownToSlack(text),
      mrkdwn: true,
    });
    return result.ts as string;
  }

  /** Debounced message update */
  queueUpdate(ts: string, text: string): void {
    this.pendingUpdates.set(ts, text);
    const existing = this.updateTimers.get(ts);
    if (existing) clearTimeout(existing);
    this.updateTimers.set(
      ts,
      setTimeout(() => this.flushUpdate(ts), UPDATE_DEBOUNCE_MS)
    );
  }

  private async flushUpdate(ts: string): Promise<void> {
    this.updateTimers.delete(ts);

    if (this.updateInFlight.has(ts)) {
      this.updateTimers.set(
        ts,
        setTimeout(() => this.flushUpdate(ts), UPDATE_DEBOUNCE_MS)
      );
      return;
    }

    const text = this.pendingUpdates.get(ts);
    if (text === undefined) return;
    this.pendingUpdates.delete(ts);

    this.updateInFlight.add(ts);
    try {
      await this.app.client.chat.update({
        channel: this.channelId,
        ts,
        text: markdownToSlack(text),
        mrkdwn: true,
      });
    } catch (err) {
      console.error("[slack] chat.update failed:", err);
    } finally {
      this.updateInFlight.delete(ts);
    }
  }

  /** Immediately flush any pending update for a ts */
  async flushAndUpdate(ts: string, text: string): Promise<void> {
    const timer = this.updateTimers.get(ts);
    if (timer) clearTimeout(timer);
    this.updateTimers.delete(ts);
    this.pendingUpdates.delete(ts);

    while (this.updateInFlight.has(ts)) {
      await new Promise((r) => setTimeout(r, 100));
    }

    await this.app.client.chat.update({
      channel: this.channelId,
      ts,
      text: markdownToSlack(text),
      mrkdwn: true,
    });
  }

  async addReaction(ts: string, emoji: string): Promise<void> {
    try {
      await this.app.client.reactions.add({
        channel: this.channelId,
        timestamp: ts,
        name: emoji,
      });
    } catch {
      // Reaction may already exist
    }
  }

  async removeReaction(ts: string, emoji: string): Promise<void> {
    try {
      await this.app.client.reactions.remove({
        channel: this.channelId,
        timestamp: ts,
        name: emoji,
      });
    } catch {
      // Reaction may not exist
    }
  }

  /** Upload a log file as a snippet in a thread */
  async uploadLogToThread(threadTs: string, logPath: string): Promise<void> {
    try {
      const content = await readFile(logPath, "utf-8");
      if (!content.trim()) return;

      await this.app.client.filesUploadV2({
        channel_id: this.channelId,
        thread_ts: threadTs,
        content,
        filename: "activity.log",
        title: "Activity Log",
      });
    } catch (err) {
      console.error("[slack] failed to upload log file:", err);
    }
  }

  async downloadFile(url: string): Promise<Buffer> {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.botToken}` },
    });
    if (!response.ok) {
      throw new Error(`Failed to download file: ${response.status} ${response.statusText}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  /** Look up the parent thread_ts for a message (for reactions on thread replies) */
  async getThreadTs(messageTs: string): Promise<string | undefined> {
    try {
      const result = await this.app.client.conversations.replies({
        channel: this.channelId,
        ts: messageTs,
        limit: 1,
      });
      const messages = result.messages as Array<{ thread_ts?: string; ts: string }> | undefined;
      if (messages && messages.length > 0) {
        return messages[0].thread_ts || messages[0].ts;
      }
    } catch {
      // Message might not exist or not be in a thread
    }
    return undefined;
  }
}
