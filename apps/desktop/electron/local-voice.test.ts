import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { serveVoice } from './local-voice'

test('viewers cannot control, take over or revoke the call; levels are separate and gated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-'))
  const send = vi.fn()
  const server = serveVoice(dir, send)
  try {
    await once(server.listener, 'listening')
    const path = join(dir, 'hermes', 'voice-ro.sock')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const view = connect(path)
    const pill = connect(server.path)
    const state = {
      owner: 'a',
      mode: 'conversation' as const,
      active: true,
      mic: true,
      voice: true,
      muted: false,
      thread: true,
      state: 'listening',
      tool: '',
      error: '',
      transcript: 'test',
      reply: ''
    }
    await once(view, 'connect')
    server.publish(state)
    expect(JSON.parse(String((await once(view, 'data'))[0]))).toMatchObject({ type: 'snapshot', transcript: 'test' })
    pill.write('{"v":1,"cmd":"subscribe"}\n')
    await once(pill, 'data')
    send.mockClear()
    const peers = Array.from({ length: 3 }, () => connect(path))
    await Promise.all(peers.map(s => once(s, 'data')))
    const extra = connect(path)
    await once(extra, 'close')
    peers[0].write('{"v":1,"owner":"a","cmd":"cancel"}\n')
    await once(peers[0], 'close')
    peers[1].destroy()
    peers[2].pause()
    const received = vi.fn()
    pill.on('data', received)
    server.levels('old', 1, 1)
    server.levels('a', 0.25, 0.5)
    expect(JSON.parse(String((await once(view, 'data'))[0]))).toEqual({
      v: 1,
      type: 'levels',
      mic: 0.25,
      assistant: 0.5
    })
    expect(received).not.toHaveBeenCalled()
    server.publish({ ...state, muted: true })
    await once(view, 'data')
    server.levels('a', 1, 0.8)
    expect(JSON.parse(String((await once(view, 'data'))[0])).mic).toBe(0)
    server.publish({ ...state, active: false })
    await once(view, 'data')
    server.levels('a', 1, 1)
    server.publish(state)
    expect(JSON.parse(String((await once(view, 'data'))[0])).type).toBe('snapshot')
    expect(send).not.toHaveBeenCalled()
    pill.write('{"v":1,"owner":"a","cmd":"hangup"}\n')
    await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith({ owner: 'a', cmd: 'hangup' }))
    view.destroy()
    peers[2].destroy()
    pill.destroy()
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test.each(['conversation', 'wake'] as const)('%s mic snapshots never time out', async mode => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-'))
  const send = vi.fn()
  const server = serveVoice(dir, send)
  try {
    await once(server.listener, 'listening')
    vi.useFakeTimers()
    server.publish({
      owner: 'a',
      mode,
      mic: true,
      muted: false,
      voice: true,
      thread: true,
      state: 'listening',
      tool: '',
      reply: '',
      transcript: '',
      error: ''
    })
    vi.advanceTimersByTime(300000)
    expect(send).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a stalled reader is evicted without delaying a healthy viewer or revoking capture', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-'))
  const send = vi.fn()
  const server = serveVoice(dir, send)
  try {
    await once(server.listener, 'listening')
    const path = join(dir, 'hermes', 'voice-ro.sock')
    const stalled = connect(path)
    stalled.pause()
    const fast = connect(path)
    await once(fast, 'connect')
    const base = {
      owner: 'a',
      mode: 'conversation' as const,
      active: true,
      mic: true,
      voice: true,
      muted: false,
      thread: true,
      state: 'listening',
      tool: '',
      error: '',
      transcript: 'demo',
      reply: ''
    }
    let bytes = 0
    fast.on('data', chunk => {
      bytes += chunk.length
    })
    for (let n = 0; n < 4; n++) {
      server.publish({ ...base, reply: 'x'.repeat(700000) })
      await vi.waitFor(() => expect(bytes).toBeGreaterThan((n + 1) * 700000))
    }
    await new Promise(resolve => setTimeout(resolve, 1200))
    const closed = once(stalled, 'close')
    stalled.resume()
    await closed
    server.publish(base)
    expect(JSON.parse(String((await once(fast, 'data'))[0])).transcript).toBe('demo')
    expect(send).not.toHaveBeenCalled()
    fast.destroy()
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('private socket, stale owner rejected, held mic revoked on disconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-'))
  const send = vi.fn()
  const server = serveVoice(dir, send)
  try {
    await once(server.listener, 'listening')
    expect(statSync(join(dir, 'hermes')).mode & 0o777).toBe(0o700)
    expect(statSync(server.path).mode & 0o777).toBe(0o600)
    const client = connect(server.path)
    await once(client, 'connect')
    server.publish({
      owner: 'a',
      mic: false,
      mode: 'ptt',
      muted: false,
      voice: true,
      thread: true,
      state: 'idle',
      tool: '',
      reply: '😀'.repeat(3000) + 'done',
      transcript: '\u0001'.repeat(3000) + 'newest',
      error: ''
    })
    client.write('{"v":1,"cmd":"subscribe"}\n')
    const [data] = await once(client, 'data')
    expect(data.length).toBeLessThanOrEqual(8192)
    const frame = JSON.parse(String(data))
    expect(frame.owner).toBe('a')
    expect(frame.reply).toMatch(/^😀+done$/u)
    expect(frame.transcript).toMatch(/newest$/)
    expect(send).toHaveBeenCalledWith({ owner: '*', cmd: 'connected' })
    client.write('{"v":1,"cmd":"subscribe","fullReply":true}\n')
    let large = ''
    while (!large.includes('\n')) {
      large += String((await once(client, 'data'))[0])
    }
    expect(JSON.parse(large).reply).toBe('😀'.repeat(3000) + 'done')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      client.write('{"v":1,"owner":"old","cmd":"cancel"}\n{"v":1,"owner":"a","cmd":"ptt","value":true}\n')
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ owner: 'a', cmd: 'ptt', value: true }))
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ cmd: 'cancel' }))
      client.write('{"v":1,"owner":"a","cmd":"ptt","value":false}\n')
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ owner: 'a', cmd: 'ptt', value: false }))
      vi.advanceTimersByTime(300000)
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ cmd: 'revoke' }))
      client.write('{"v":1,"owner":"a","cmd":"ptt","value":true}\n')
      await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith({ owner: 'a', cmd: 'ptt', value: true }))
    } finally {
      vi.useRealTimers()
    }
    client.destroy()
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ owner: 'a', cmd: 'revoke' }))
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
