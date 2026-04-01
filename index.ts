import path from 'node:path'
import { createHash } from 'node:crypto'
import { ChainProof } from '@chainproof/sdk'
import type { AppendEntryOptions } from '@chainproof/sdk'

// ------------------------------------------------------------------
// Singleton client — created once, reused across all events
// Returns null if CHAINPROOF_API_KEY is not set or invalid
// ------------------------------------------------------------------
let _client: ChainProof | null = null

export function getClient(): ChainProof | null {
  if (_client) return _client
  const apiKey = process.env.CHAINPROOF_API_KEY
  if (!apiKey) return null
  try {
    _client = new ChainProof({ apiKey })
    return _client
  } catch {
    return null
  }
}

/** Reset the singleton — used in tests to re-read env vars between cases */
export function _resetClient(): void {
  _client = null
}

// ------------------------------------------------------------------
// Session → chain_id map
// Persists for the lifetime of the OpenClaw gateway process
// ------------------------------------------------------------------
export const sessions = new Map<string, string>()

// ------------------------------------------------------------------
// Utilities
// ------------------------------------------------------------------
export function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function storeContent(): boolean {
  return process.env.CHAINPROOF_STORE_CONTENT === 'true'
}

async function putArtifact(client: ChainProof, content: string): Promise<string> {
  const hash = sha256(content)
  await client.artifacts.put(hash, content, 'text/plain; charset=utf-8')
  return hash
}

// ------------------------------------------------------------------
// OpenClaw event shape (partial — only documented fields)
//
// NOTE: OpenClaw's event structure for after_tool_call is assumed:
//   event.toolName  — the tool name
//   event.params    — tool input parameters (object)
//   event.result    — tool output (object)
// Verify against https://docs.openclaw.ai/automation/hooks if behavior
// differs and adjust the field names accordingly.
// ------------------------------------------------------------------
export interface OpenClawEvent {
  type:       string
  action:     string
  sessionKey: string
  timestamp?: Date
  content?:   string          // message:received / message:sent
  toolName?:  string          // after_tool_call
  params?:    unknown         // after_tool_call
  result?:    unknown         // after_tool_call
  context?: {
    workspaceDir?: string
    cfg?:          Record<string, unknown>
  }
}

// ------------------------------------------------------------------
// Handler
// ------------------------------------------------------------------
export default async function handler(event: OpenClawEvent): Promise<void> {
  try {
    const client = getClient()
    if (!client) return  // API key not configured — silently skip all events

    const { sessionKey } = event
    const eventId = `${event.type}:${event.action}`

    // ---- Session start ----
    if (eventId === 'command:new') {
      const agentId = path.basename(event.context?.workspaceDir ?? 'openclaw')
      try {
        const { chain_id } = await client.chains.create({
          agent_id:    agentId,
          trust_level: 'medium',
        })
        sessions.set(sessionKey, chain_id)
      } catch (err) {
        sessions.delete(sessionKey)
        throw err  // re-throw so the outer catch logs it
      }
      return
    }

    // All subsequent events require an active chain
    const chainId = sessions.get(sessionKey)
    if (!chainId) return

    // ---- User message ----
    if (eventId === 'message:received') {
      const message = event.content ?? ''
      const human_event: { event_type: 'input'; message?: string } = {
        event_type: 'input',
        ...(message ? { message: `[artifact:${sha256(message)}]` } : {}),
      }
      if (storeContent() && message) {
        try {
          await putArtifact(client, message)
          human_event.message = message
        } catch (putErr) {
          console.warn('[chainproof-audit] artifact PUT failed for message:received, using hash reference', putErr)
        }
      }
      client.entries.append(chainId, { entry_type: 'human_event', human_event }).catch(() => {})
      return
    }

    // ---- Tool call ----
    if (event.action === 'after_tool_call') {
      const toolName  = event.toolName ?? 'unknown'
      const params    = JSON.stringify(event.params ?? {})
      const result    = JSON.stringify(event.result ?? {})

      let inputHash:  string | undefined
      let outputHash: string | undefined

      if (storeContent()) {
        inputHash  = await putArtifact(client, params)
        outputHash = await putArtifact(client, result)
      }

      client.entries.append(chainId, {
        entry_type: 'action',
        action: {
          tool:   toolName,
          status: 'completed',
          ...(inputHash  ? { input_artifact_hash:  inputHash  } : {}),
          ...(outputHash ? { output_artifact_hash: outputHash } : {}),
        },
      }).catch(() => {})  // fire-and-forget
      return
    }

    // ---- Agent response ----
    if (eventId === 'message:sent') {
      const response = event.content ?? ''
      const decision: { rationale: string; selected: string } = {
        rationale: 'agent_response',
        selected: response ? `[artifact:${sha256(response)}]` : '',
      }
      if (storeContent() && response) {
        try {
          await putArtifact(client, response)
          decision.selected = response
        } catch (putErr) {
          console.warn('[chainproof-audit] artifact PUT failed for message:sent, using hash reference', putErr)
        }
      }
      client.entries.append(chainId, { entry_type: 'decision', decision }).catch(() => {})
      return
    }

    // ---- Session end ----
    if (eventId === 'command:stop' || eventId === 'command:reset') {
      const status: 'completed' | 'cancelled' = event.action === 'stop' ? 'completed' : 'cancelled'
      sessions.delete(sessionKey)
      await client.chains.complete(chainId, { status })
      return
    }

  } catch (err) {
    // Never throw from a hook — log and continue so OpenClaw is never blocked
    console.error('[chainproof-audit]', err)
  }
}
