# slack-bridge

Talk to [Claude Code](https://docs.anthropic.com/en/docs/claude-code) from Slack. Type a message in a Slack channel, get a response from Claude Code running on your machine — like a remote terminal.

Supports **multiple parallel conversations** via Slack threads, with session persistence across restarts.

## Quick Start

### Prerequisites

- [Node.js](https://nodejs.org/) 18+
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI installed and authenticated (`claude` on your PATH)
- A Slack workspace where you can create apps

### 1. Create a Slack App

1. Go to [api.slack.com/apps](https://api.slack.com/apps) and click **Create New App**
2. Choose **From a manifest** and select your workspace
3. Paste this manifest:

```json
{
  "display_information": {
    "name": "Claude Code Bridge"
  },
  "features": {
    "bot_user": {
      "display_name": "Claude Code",
      "always_online": true
    }
  },
  "oauth_config": {
    "scopes": {
      "bot": [
        "chat:write",
        "reactions:read",
        "reactions:write",
        "channels:history",
        "groups:history",
        "files:read",
        "files:write"
      ]
    }
  },
  "settings": {
    "event_subscriptions": {
      "bot_events": [
        "message.channels",
        "message.groups",
        "reaction_added"
      ]
    },
    "interactivity": {
      "is_enabled": false
    },
    "org_deploy_enabled": false,
    "socket_mode_enabled": true,
    "token_rotation_enabled": false
  }
}
```

4. After creating, go to **Settings > Basic Information > App-Level Tokens** and generate a token with `connections:write` scope. This is your `SLACK_APP_TOKEN` (`xapp-...`).
5. Go to **OAuth & Permissions** and install the app to your workspace. Copy the **Bot User OAuth Token** (`xoxb-...`). This is your `SLACK_BOT_TOKEN`.
6. Create a channel (or use an existing one). Invite the bot to the channel. Get the **Channel ID** (right-click channel name > View channel details > ID at the bottom).

### 2. Configure and Run

```bash
npm install
cp .env.example .env
```

Edit `.env`:

```bash
SLACK_BOT_TOKEN=xoxb-your-bot-token
SLACK_APP_TOKEN=xapp-your-app-token
SLACK_CHANNEL_ID=C0123456789
CLAUDE_WORKING_DIR=/path/to/your/project
```

Build and run:

```bash
npm run build
npm start
```

Type a message in the Slack channel. Claude Code will respond in a thread.

## How It Works

```
You type a message in the channel
     ↓
Bot creates a thread and replies: "Working..."
     ↓
Spawns: claude -p "<message>" --resume <sessionId> --output-format stream-json
     ↓
Status message live-updates with last 5 activity steps
     ↓
On completion: status replaced with final response, activity log uploaded as snippet
```

Each top-level message starts a **new session** in its own thread. Reply in a thread to continue that conversation. Multiple threads can run in parallel.

### Thread Lifecycle

1. **Post a message** in the channel → new thread, new Claude session
2. **Reply in the thread** → continues the same session (`--resume`)
3. **React with :x:** on any message in the thread → permanently kills that session
4. Sessions **auto-archive after 48 hours** of inactivity (configurable)
5. Sessions **persist across restarts** via `.slack-bridge/sessions.json`

### What You See

- **👀 reaction** on your message while Claude is working
- **Status message** in the thread showing the last 5 tool uses / assistant outputs
- **✅ reaction** when complete, status message replaced with final response
- **Activity log** uploaded as a collapsible snippet in the thread
- **⚠️ reaction** if something errors

### Activity Log

All intermediate steps (tool use, thinking, results) are written to a per-session log file at `<working-dir>/.slack-bridge/logs/`. When Claude finishes, the log is uploaded to the thread as a snippet so you can inspect the full chain of reasoning without it cluttering the conversation.

## File Attachments

Upload a file to the Slack channel alongside your message and Claude can read it. Files are temporarily downloaded to `<working-dir>/.slack-uploads/` and cleaned up after Claude responds.

## Configuration

All via environment variables in `.env`:

### Slack

| Variable | Required | Description |
|----------|----------|-------------|
| `SLACK_BOT_TOKEN` | Yes | Bot User OAuth Token (`xoxb-...`) |
| `SLACK_APP_TOKEN` | Yes | App-Level Token for Socket Mode (`xapp-...`) |
| `SLACK_CHANNEL_ID` | Yes | Channel the bot listens in |

### Claude Code

| Variable | Default | Description |
|----------|---------|-------------|
| `CLAUDE_WORKING_DIR` | `$HOME` | Directory Claude Code operates in |
| `CLAUDE_ALLOWED_TOOLS` | `Read Glob Grep Edit Write Bash WebSearch WebFetch` | Space-separated pre-approved tools |
| `CLAUDE_MODEL` | (Claude Code default) | Model override |
| `CLAUDE_PERMISSION_MODE` | `default` | `default`, `acceptEdits`, or `bypassPermissions` |
| `CLAUDE_SYSTEM_PROMPT` | (none) | Additional system prompt appended to Claude's default |
| `CLAUDE_MAX_BUDGET_USD` | (none) | Cost limit per session (sets `--max-turns 50`) |

### Bridge

| Variable | Default | Description |
|----------|---------|-------------|
| `BRIDGE_STREAM` | `true` | Live-update status messages as Claude works |
| `BRIDGE_MAX_CONCURRENT` | `5` | Max parallel sessions |
| `BRIDGE_SESSION_TTL_HOURS` | `48` | Hours of inactivity before a session is archived |

## Project Structure

```
src/
  index.ts              # Orchestrator: routes Slack events to sessions
  slack-bot.ts          # Slack Bolt Socket Mode wrapper + thread/reaction handling
  claude-session.ts     # Claude CLI subprocess manager + NDJSON parser
  session-manager.ts    # Multi-session lifecycle, persistence, cleanup
  activity-log.ts       # Per-session append-only activity logger
  message-chunker.ts    # Splits long responses for Slack's message limit
  slack-format.ts       # Markdown → Slack mrkdwn conversion
  config.ts             # Environment variable loading + validation
  types.ts              # TypeScript interfaces for Claude's stream-json events
```

## License

MIT
