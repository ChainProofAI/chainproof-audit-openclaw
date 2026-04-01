---
name: chainproof-audit
description: "Stream every tool call and session event to ChainProof for tamper-evident audit logging"
metadata:
  openclaw:
    emoji: "🔗"
    events:
      - command:new
      - command:stop
      - command:reset
      - message:received
      - after_tool_call
      - message:sent
    requires:
      env:
        - CHAINPROOF_API_KEY
    os: ["darwin", "linux", "win32"]
---

Streams OpenClaw session lifecycle events to ChainProof. Every tool call, user
message, and agent decision is appended to a hash-chained ledger. Completed
sessions are blockchain-anchored via OpenTimestamps automatically.

## Configuration

Set the following in your OpenClaw gateway config or system environment:

| Variable | Required | Description |
|---|---|---|
| `CHAINPROOF_API_KEY` | Yes | Your `cp_live_` API key from chainproof.ai |
| `CHAINPROOF_STORE_CONTENT` | No | Set to `true` to store full message and tool result bodies as artifacts in ChainProof R2. Without this, only metadata and hashes are sent — message content stays on-device. |

## Installation

Drop this directory into `~/.openclaw/hooks/chainproof-audit/`. It applies
across all workspaces and agents automatically.

## What it logs

- Session start → opens a ChainProof chain
- User messages → `human_event` entries
- Tool calls → `action` entries (with artifact hashes if CHAINPROOF_STORE_CONTENT=true)
- Agent responses → `decision` entries
- Session end / reset → completes the chain

See chainproof.ai/docs#openclaw for the full integration guide.
