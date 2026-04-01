import { describe, it, expect, beforeEach, vi } from 'vitest'

// --- Mock @chainproof/sdk before importing handler ---
const mockCreate   = vi.fn()
const mockComplete = vi.fn()
const mockAppend   = vi.fn()
const mockPut      = vi.fn()

vi.mock('@chainproof/sdk', () => ({
  ChainProof: vi.fn().mockImplementation(() => ({
    chains:    { create: mockCreate, complete: mockComplete },
    entries:   { append: mockAppend },
    artifacts: { put: mockPut },
  })),
}))

import handler, { sessions, sha256, storeContent, _resetClient } from '../index.js'

// Helper: build a minimal OpenClaw event
function event(type: string, action: string, sessionKey: string, extra: Record<string, unknown> = {}) {
  return { type, action, sessionKey, ...extra }
}

describe('sha256', () => {
  it('returns a 64-char hex string for known input', () => {
    const result = sha256('hello')
    expect(result).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
    expect(result).toHaveLength(64)
  })
})

describe('storeContent', () => {
  it('returns false when CHAINPROOF_STORE_CONTENT is not set', () => {
    delete process.env.CHAINPROOF_STORE_CONTENT
    expect(storeContent()).toBe(false)
  })

  it('returns true when CHAINPROOF_STORE_CONTENT is "true"', () => {
    process.env.CHAINPROOF_STORE_CONTENT = 'true'
    expect(storeContent()).toBe(true)
    delete process.env.CHAINPROOF_STORE_CONTENT
  })

  it('returns false when CHAINPROOF_STORE_CONTENT is "1" (only "true" is accepted)', () => {
    process.env.CHAINPROOF_STORE_CONTENT = '1'
    expect(storeContent()).toBe(false)
    delete process.env.CHAINPROOF_STORE_CONTENT
  })
})

describe('handler — session lifecycle', () => {
  beforeEach(() => {
    _resetClient()
    sessions.clear()
    vi.clearAllMocks()
    process.env.CHAINPROOF_API_KEY = 'cp_live_test_key'
    delete process.env.CHAINPROOF_STORE_CONTENT
    mockCreate.mockResolvedValue({ chain_id: 'chain-abc', chain_head: 'h0', status: 'active', started_at: '' })
    mockComplete.mockResolvedValue({ chain_id: 'chain-abc', status: 'completed', chain_head: 'hN', completed_at: '' })
    mockAppend.mockResolvedValue({ entry_id: 'e1', sequence: 1, entry_hash: 'h1', previous_entry_hash: 'h0', timestamp: '' })
    mockPut.mockResolvedValue({ hash: 'sha256', bytes: 10, stored: true })
  })

  it('command:new creates a chain using workspace basename as agent_id', async () => {
    await handler(event('command', 'new', 'sess-1', {
      context: { workspaceDir: '/home/user/.openclaw/workspaces/sales-bot' },
    }))
    expect(mockCreate).toHaveBeenCalledWith({ agent_id: 'sales-bot', trust_level: 'medium' })
    expect(sessions.get('sess-1')).toBe('chain-abc')
  })

  it('command:new with no workspaceDir falls back to "openclaw" as agent_id', async () => {
    await handler(event('command', 'new', 'sess-2'))
    expect(mockCreate).toHaveBeenCalledWith({ agent_id: 'openclaw', trust_level: 'medium' })
  })

  it('command:new with no CHAINPROOF_API_KEY does nothing', async () => {
    delete process.env.CHAINPROOF_API_KEY
    _resetClient()
    await handler(event('command', 'new', 'sess-1'))
    expect(mockCreate).not.toHaveBeenCalled()
    expect(sessions.size).toBe(0)
  })

  it('command:stop completes chain with status "completed" and removes session', async () => {
    sessions.set('sess-1', 'chain-abc')
    await handler(event('command', 'stop', 'sess-1'))
    expect(mockComplete).toHaveBeenCalledWith('chain-abc', { status: 'completed' })
    expect(sessions.has('sess-1')).toBe(false)
  })

  it('command:reset completes chain with status "cancelled" and removes session', async () => {
    sessions.set('sess-1', 'chain-abc')
    await handler(event('command', 'reset', 'sess-1'))
    expect(mockComplete).toHaveBeenCalledWith('chain-abc', { status: 'cancelled' })
    expect(sessions.has('sess-1')).toBe(false)
  })

  it('events for an unknown sessionKey are silently dropped', async () => {
    await handler(event('message', 'received', 'unknown-session', { content: 'hello' }))
    expect(mockAppend).not.toHaveBeenCalled()
  })
})

describe('handler — message logging', () => {
  beforeEach(() => {
    _resetClient()
    sessions.clear()
    vi.clearAllMocks()
    process.env.CHAINPROOF_API_KEY = 'cp_live_test_key'
    delete process.env.CHAINPROOF_STORE_CONTENT
    sessions.set('sess-1', 'chain-abc')
    mockAppend.mockResolvedValue({ entry_id: 'e1', sequence: 1, entry_hash: 'h1', previous_entry_hash: 'h0', timestamp: '' })
    mockPut.mockResolvedValue({ hash: 'sha256', bytes: 10, stored: true })
  })

  it('message:received appends human_event with hash reference when STORE_CONTENT is false', async () => {
    await handler(event('message', 'received', 'sess-1', { content: 'Hello agent' }))
    expect(mockPut).not.toHaveBeenCalled()
    expect(mockAppend).toHaveBeenCalledWith('chain-abc', {
      entry_type: 'human_event',
      human_event: {
        event_type: 'input',
        message: `[artifact:${sha256('Hello agent')}]`,
      },
    })
  })

  it('message:received stores artifact and sends full message when STORE_CONTENT is true', async () => {
    process.env.CHAINPROOF_STORE_CONTENT = 'true'
    await handler(event('message', 'received', 'sess-1', { content: 'Hello agent' }))
    expect(mockPut).toHaveBeenCalledWith(
      sha256('Hello agent'),
      'Hello agent',
      'text/plain; charset=utf-8',
    )
    expect(mockAppend).toHaveBeenCalledWith('chain-abc', {
      entry_type: 'human_event',
      human_event: { event_type: 'input', message: 'Hello agent' },
    })
  })

  it('message:sent appends decision entry with hash reference when STORE_CONTENT is false', async () => {
    await handler(event('message', 'sent', 'sess-1', { content: 'Here is your answer' }))
    expect(mockPut).not.toHaveBeenCalled()
    expect(mockAppend).toHaveBeenCalledWith('chain-abc', {
      entry_type: 'decision',
      decision: {
        rationale: 'agent_response',
        selected: `[artifact:${sha256('Here is your answer')}]`,
      },
    })
  })

  it('message:sent stores artifact and sends full response when STORE_CONTENT is true', async () => {
    process.env.CHAINPROOF_STORE_CONTENT = 'true'
    await handler(event('message', 'sent', 'sess-1', { content: 'Here is your answer' }))
    expect(mockPut).toHaveBeenCalledWith(
      sha256('Here is your answer'),
      'Here is your answer',
      'text/plain; charset=utf-8',
    )
    expect(mockAppend).toHaveBeenCalledWith('chain-abc', {
      entry_type: 'decision',
      decision: { rationale: 'agent_response', selected: 'Here is your answer' },
    })
  })
})

describe('handler — tool call logging', () => {
  beforeEach(() => {
    _resetClient()
    sessions.clear()
    vi.clearAllMocks()
    process.env.CHAINPROOF_API_KEY = 'cp_live_test_key'
    delete process.env.CHAINPROOF_STORE_CONTENT
    sessions.set('sess-1', 'chain-abc')
    mockAppend.mockResolvedValue({ entry_id: 'e1', sequence: 1, entry_hash: 'h1', previous_entry_hash: 'h0', timestamp: '' })
    mockPut.mockResolvedValue({ hash: 'sha256', bytes: 10, stored: true })
  })

  it('after_tool_call appends action entry without artifact hashes when STORE_CONTENT is false', async () => {
    await handler(event('tool', 'after_tool_call', 'sess-1', {
      toolName: 'http_request',
      params: { url: 'https://example.com' },
      result: { status: 200 },
    }))
    expect(mockPut).not.toHaveBeenCalled()
    expect(mockAppend).toHaveBeenCalledWith('chain-abc', {
      entry_type: 'action',
      action: { tool: 'http_request', status: 'completed' },
    })
  })

  it('after_tool_call stores params + result artifacts and includes hashes when STORE_CONTENT is true', async () => {
    process.env.CHAINPROOF_STORE_CONTENT = 'true'
    const params = { url: 'https://example.com' }
    const result = { status: 200 }
    const paramsStr = JSON.stringify(params)
    const resultStr = JSON.stringify(result)

    await handler(event('tool', 'after_tool_call', 'sess-1', {
      toolName: 'http_request',
      params,
      result,
    }))

    expect(mockPut).toHaveBeenCalledTimes(2)
    expect(mockPut).toHaveBeenCalledWith(sha256(paramsStr), paramsStr, 'text/plain; charset=utf-8')
    expect(mockPut).toHaveBeenCalledWith(sha256(resultStr), resultStr, 'text/plain; charset=utf-8')
    expect(mockAppend).toHaveBeenCalledWith('chain-abc', {
      entry_type: 'action',
      action: {
        tool: 'http_request',
        status: 'completed',
        input_artifact_hash:  sha256(paramsStr),
        output_artifact_hash: sha256(resultStr),
      },
    })
  })

  it('after_tool_call falls back to "unknown" tool name when toolName is missing', async () => {
    await handler(event('tool', 'after_tool_call', 'sess-1', {}))
    expect(mockAppend).toHaveBeenCalledWith('chain-abc', {
      entry_type: 'action',
      action: { tool: 'unknown', status: 'completed' },
    })
  })
})

describe('handler — error resilience', () => {
  beforeEach(() => {
    _resetClient()
    sessions.clear()
    vi.clearAllMocks()
    process.env.CHAINPROOF_API_KEY = 'cp_live_test_key'
    delete process.env.CHAINPROOF_STORE_CONTENT
    sessions.set('sess-1', 'chain-abc')
    mockCreate.mockResolvedValue({ chain_id: 'chain-abc', chain_head: 'h0', status: 'active', started_at: '' })
  })

  it('SDK error on entries.append does not throw from handler (fire-and-forget)', async () => {
    mockAppend.mockRejectedValue(new Error('network error'))
    await expect(
      handler(event('message', 'received', 'sess-1', { content: 'hello' }))
    ).resolves.not.toThrow()
  })

  it('SDK error on chains.create is caught and does not throw', async () => {
    mockCreate.mockRejectedValue(new Error('api error'))
    await expect(
      handler(event('command', 'new', 'sess-1', {
        context: { workspaceDir: '/home/user/.openclaw/workspaces/my-bot' },
      }))
    ).resolves.not.toThrow()
    expect(sessions.has('sess-1')).toBe(false)
  })
})
