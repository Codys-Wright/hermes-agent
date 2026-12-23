import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { serveVoice } from './local-voice'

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
