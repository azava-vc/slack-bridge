# slack-bridge

Talk to [Claude Code](https://docs.anthropic.com/en/docs/claude-code) from Slack. Type a message in a Slack channel, get a response from Claude Code running on your machine -- like a remote terminal.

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
        "reactions:write",
        "channels:history",
        "groups:history",
        "files:read"
      ]
    }
  },
  "settings": {
    "event_subscriptions": {
      "bot_events": [
        "message.channels",
        "message.groups"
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

Type a message in the Slack channel. Claude Code will respond.

## How It Works

```
You type in Slack
     |
Slack Bot (Socket Mode) picks it up instantly
     |
Spawns: claude -p "<message>" --resume <sessionId> --output-format stream-json --allowedTools ...
     |
Posts "Thinking..." --> live-updates with streamed tokens --> posts final response
     |
Thread replies contain each intermediate step (tool use, thinking)
```

Each message spawns a fresh `claude -p` process with `--resume` to maintain conversation context. Tool permissions are pre-approved via `--allowedTools` so Claude never stalls waiting for terminal input.

The top-level message shows the latest response. Click into the thread to see the full chain of thinking and tool use.

## Commands

Type these in the Slack channel:

| Command | What it does |
|---------|-------------|
| `!reset` | Clear session, start a fresh conversation |
| `!abort` | Kill the current Claude run |
| `!status` | Show if Claude is busy and the current session ID |

Sending a new message while Claude is working automatically aborts the previous run.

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

### Bridge

| Variable | Default | Description |
|----------|---------|-------------|
| `BRIDGE_STREAM` | `true` | Live-update messages as tokens stream in |

## Project Structure

```
src/
  index.ts              # Orchestrator: wires Slack events to Claude subprocess
  slack-bot.ts          # Slack Bolt Socket Mode wrapper
  claude-session.ts     # Claude CLI subprocess manager + NDJSON parser
  message-chunker.ts    # Splits long responses for Slack's message limit
  config.ts             # Environment variable loading + validation
  types.ts              # TypeScript interfaces for Claude's stream-json events
```

## License

MIT
