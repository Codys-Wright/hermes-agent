import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { serveVoice } from './local-voice'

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
      reply: '',
      transcript: '',
      error: ''
    })
    client.write('{"v":1,"cmd":"subscribe"}\n')
    const [data] = await once(client, 'data')
    expect(JSON.parse(String(data)).owner).toBe('a')
    client.write('{"v":1,"owner":"old","cmd":"cancel"}\n{"v":1,"owner":"a","cmd":"ptt","value":true}\n')
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ owner: 'a', cmd: 'ptt', value: true }))
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ cmd: 'cancel' }))
    client.destroy()
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ owner: 'a', cmd: 'revoke' }))
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
