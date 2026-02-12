import App from "@slack/bolt";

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

export interface SlackMessage {
  text: string;
  files: SlackFile[];
}

export type MessageHandler = (message: SlackMessage) => void;

const UPDATE_DEBOUNCE_MS = 2000;

export class SlackBot {
  private app: InstanceType<typeof App.App>;
  private channelId: string;
  private botUserId: string | null = null;

  // Debounced update queue: keeps only the latest text per message ts.
  // A flush is scheduled after UPDATE_DEBOUNCE_MS. If new text arrives
  // before the flush fires, the old text is discarded and the timer resets.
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
  }

  async start(): Promise<void> {
    const authResult = await this.app.client.auth.test();
    this.botUserId = authResult.user_id as string;
    await this.app.start();
  }

  onMessage(handler: MessageHandler): void {
    // Catch-all to see if ANY events arrive
    this.app.event("message", async ({ event }) => {
      console.error(`[slack:event] message event received:`, JSON.stringify(event).slice(0, 500));

      const msg = event as unknown as Record<string, unknown>;

      if (msg.channel !== this.channelId) {
        console.error(`[slack:event] filtered: wrong channel (${msg.channel} !== ${this.channelId})`);
        return;
      }
      if (msg.bot_id) {
        console.error(`[slack:event] filtered: bot message`);
        return;
      }
      if (msg.subtype && msg.subtype !== "file_share") {
        console.error(`[slack:event] filtered: subtype=${msg.subtype}`);
        return;
      }
      if (msg.thread_ts) {
        console.error(`[slack:event] filtered: thread reply`);
        return;
      }

      const files = ((msg.files as SlackFile[] | undefined) || []).map((f) => ({
        id: f.id,
        name: f.name,
        mimetype: f.mimetype,
        url_private_download: f.url_private_download,
        url_private: f.url_private,
      }));

      if (!msg.text && files.length === 0) {
        console.error(`[slack:event] filtered: no text and no files`);
        return;
      }

      console.error(`[slack:event] passing to handler: text="${((msg.text as string) || "").slice(0, 100)}" files=${files.length}`);
      handler({ text: (msg.text as string) || "", files });
    });
  }

  async postMessage(text: string): Promise<string> {
    const result = await this.app.client.chat.postMessage({
      channel: this.channelId,
      text,
      mrkdwn: true,
    });
    return result.ts as string;
  }

  /**
   * Debounced message update. Only the most recent text for a given ts
   * is kept. Flushes at most once per UPDATE_DEBOUNCE_MS, and waits for
   * any in-flight update to finish before sending the next one.
   */
  queueUpdate(ts: string, text: string): void {
    console.error(`[slack] queueUpdate ts=${ts} textLen=${text.length}`);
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
      console.error(`[slack] flushUpdate ts=${ts} — in-flight, rescheduling`);
      this.updateTimers.set(
        ts,
        setTimeout(() => this.flushUpdate(ts), UPDATE_DEBOUNCE_MS)
      );
      return;
    }

    const text = this.pendingUpdates.get(ts);
    if (text === undefined) return;
    this.pendingUpdates.delete(ts);

    console.error(`[slack] flushUpdate ts=${ts} — sending chat.update (${text.length} chars)`);
    this.updateInFlight.add(ts);
    try {
      await this.app.client.chat.update({
        channel: this.channelId,
        ts,
        text,
        mrkdwn: true,
      });
      console.error(`[slack] flushUpdate ts=${ts} — success`);
    } catch (err) {
      console.error("[slack] chat.update failed:", err);
    } finally {
      this.updateInFlight.delete(ts);
    }
  }

  /**
   * Immediately flush any pending update for a ts (used for the final message).
   * Waits for in-flight updates to finish first.
   */
  async flushAndUpdate(ts: string, text: string): Promise<void> {
    console.error(`[slack] flushAndUpdate ts=${ts} — final message (${text.length} chars)`);
    const timer = this.updateTimers.get(ts);
    if (timer) clearTimeout(timer);
    this.updateTimers.delete(ts);
    this.pendingUpdates.delete(ts);

    while (this.updateInFlight.has(ts)) {
      console.error(`[slack] flushAndUpdate ts=${ts} — waiting for in-flight`);
      await new Promise((r) => setTimeout(r, 100));
    }

    await this.app.client.chat.update({
      channel: this.channelId,
      ts,
      text,
      mrkdwn: true,
    });
    console.error(`[slack] flushAndUpdate ts=${ts} — done`);
  }

  async postThreadReply(threadTs: string, text: string): Promise<string> {
    const result = await this.app.client.chat.postMessage({
      channel: this.channelId,
      thread_ts: threadTs,
      text,
      mrkdwn: true,
    });
    return result.ts as string;
  }

  async downloadFile(url: string): Promise<Buffer> {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.app.client.token}` },
    });
    if (!response.ok) {
      throw new Error(`Failed to download file: ${response.status} ${response.statusText}`);
    }
    return Buffer.from(await response.arrayBuffer());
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
}
