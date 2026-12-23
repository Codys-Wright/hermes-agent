import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'

export interface Snapshot {
  owner: string
  mode: 'off' | 'ptt' | 'conversation' | 'wake'
  state: string
  muted: boolean
  mic: boolean
  thread: boolean
  voice: boolean
  active?: boolean
  controls?: boolean
  working?: boolean
  busy?: boolean
  result?: boolean
  wakeArmed?: boolean
  notice?: string
  task?: string
  agent?: string
  engine?: string
  transcript: string
  reply: string
  tool: string
  error: string
}
export interface Command {
  owner: string
  cmd:
    | 'ptt'
    | 'mode'
    | 'mute'
    | 'voice'
    | 'open'
    | 'cancel'
    | 'revoke'
    | 'lock'
    | 'unlock'
    | 'connected'
    | 'hangup'
    | 'stopTask'
    | 'dismiss'
  task?: string
  value?: boolean | Snapshot['mode']
}

function privateDirectory(path: string) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077) {
    throw new Error('Private runtime directory required')
  }
}

// One local controller. No history, audio, free-form prompts or arbitrary RPC.
export function serveVoice(runtime: string, send: (command: Command) => void) {
  if (!runtime.startsWith('/')) {
    throw new Error('Missing runtime directory')
  }
  privateDirectory(runtime)
  const dir = join(runtime, 'hermes')
  mkdirSync(dir, { mode: 0o700, recursive: true })
  privateDirectory(dir)
  const path = join(dir, 'voice-v1.sock')
  if (Buffer.byteLength(path) > 107) {
    throw new Error('Socket path too long')
  }
  let peer: Socket | undefined
  let state: Snapshot | undefined
  let fullReply = false
  let subscribed = false
  let seq = 0
  let deadline: NodeJS.Timeout | undefined
  function revoke() {
    clearTimeout(deadline)
    deadline = undefined
    if (state) {
      send({ owner: state.owner, cmd: 'revoke' })
    }
    state = undefined
  }
  function drop() {
    revoke()
    subscribed = false
    peer?.destroy()
    peer = undefined
  }
  function broadcast() {
    if (!peer || !subscribed || !state || peer.writableNeedDrain) {
      return
    }
    // Keep the newest words of both speakers. Count escaped UTF-8 bytes, not
    // JS characters: even a short caption can exceed the wire limit.
    const frame = { ...state, seq: ++seq, v: 1 }
    let line = JSON.stringify(frame) + '\n'
    if (fullReply && Buffer.byteLength(line) <= 1048576) {
      peer.write(line)
      return
    }
    if (Buffer.byteLength(line) > 8192) {
      const base = JSON.stringify({ ...frame, transcript: '', reply: '' }) + '\n'
      const budget = Math.floor((8192 - Buffer.byteLength(base)) / 2)
      for (const key of ['transcript', 'reply'] as const) {
        const chars = Array.from(frame[key])
        let remaining = budget
        let i = chars.length
        while (i && (remaining -= Buffer.byteLength(JSON.stringify(chars[i - 1])) - 2) >= 0) {
          i--
        }
        frame[key] = chars.slice(i).join('')
      }
      line = JSON.stringify(frame) + '\n'
    }
    if (Buffer.byteLength(line) <= 8192) {
      peer.write(line)
    } else {
      drop()
    }
  }
  function receive(line: string) {
    const frame = JSON.parse(line)
    if (frame?.v !== 1) {
      return
    }
    const { cmd, owner, value } = frame
    if (cmd === 'subscribe') {
      fullReply = frame.fullReply === true
      if (!subscribed) {
        send({ owner: '*', cmd: 'connected' })
      }
      subscribed = true
      broadcast()
      return
    }
    if (!subscribed || !state || owner !== state.owner) {
      return
    }
    if (cmd === 'stopTask' && state.working && state.task && frame.task === state.task) {
      send({ owner, cmd, task: state.task })
      return
    }
    if (
      cmd === 'cancel' ||
      cmd === 'hangup' ||
      (cmd === 'ptt' && value === false) ||
      (cmd === 'mute' && value === true) ||
      (cmd === 'mode' && ['off', 'ptt', 'conversation', 'wake'].includes(value))
    ) {
      clearTimeout(deadline)
      deadline = undefined
    }
    if (cmd === 'cancel' || cmd === 'open' || cmd === 'hangup' || cmd === 'dismiss') {
      send({ cmd, owner })
    }
    if (cmd === 'mode' && ['off', 'ptt', 'conversation', 'wake'].includes(value)) {
      if (!state.muted || value === 'off' || value === 'ptt') {
        send({ cmd, owner, value })
      }
    }
    if (typeof value !== 'boolean') {
      return
    }
    if (cmd === 'mute' || cmd === 'voice') {
      send({ cmd, owner, value })
    }
    if (cmd === 'ptt' && state.mode === 'ptt' && !state.muted) {
      if (value && !deadline) {
        deadline = setTimeout(drop, 60000)
      }
      send({ cmd, owner, value })
    }
  }
  const listener = createServer(socket => {
    if (peer) {
      socket.destroy()
      return
    }
    peer = socket
    let pending = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      if (peer !== socket) {
        return
      }
      pending += String(chunk)
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      try {
        if (Buffer.byteLength(pending) > 8192) {
          return drop()
        }
        for (const line of lines) {
          if (Buffer.byteLength(line) > 8192) {
            return drop()
          }
          receive(line)
        }
      } catch {
        drop()
      }
    })
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      if (peer === socket) {
        drop()
      }
    })
  })
  // A second listener keeps admission, backpressure and teardown completely
  // separate. No role negotiation or command parser on this socket.
  const viewers = new Set<Socket>()
  let viewerSeq = 0
  function writeView(socket: Socket, line: string) {
    if (socket.destroyed) {
      return
    }
    try {
      if (!socket.write(line)) {
        // A large, healthy snapshot can also cross highWaterMark. Allow a
        // bounded drain window, but never enqueue a second frame behind it.
        const deadline = setTimeout(() => socket.destroy(), 1000)
        const clear = () => {
          clearTimeout(deadline)
          socket.off('close', clear)
          socket.off('drain', clear)
        }
        socket.once('drain', clear)
        socket.once('close', clear)
      }
    } catch {
      socket.destroy()
    }
  }
  function snapshotForViewers(target?: Socket) {
    if (!state || !viewers.size) {
      return
    }
    const line =
      JSON.stringify({
        ...state,
        owner: undefined,
        task: undefined,
        controls: undefined,
        v: 1,
        type: 'snapshot',
        seq: ++viewerSeq
      }) + '\n'
    if (Buffer.byteLength(line) > 1048576) {
      for (const socket of target ? [target] : viewers) {
        socket.destroy()
      }
      return
    }
    for (const socket of viewers) {
      if ((!target || target === socket) && !socket.writableNeedDrain) {
        writeView(socket, line)
      }
    }
  }
  const reader = createServer(socket => {
    socket.on('error', () => socket.destroy())
    if (viewers.size >= 4) {
      socket.destroy()
      return
    }
    viewers.add(socket)
    socket.once('close', () => viewers.delete(socket))
    socket.once('data', () => socket.destroy())
    snapshotForViewers(socket)
  })
  const viewPath = join(dir, 'voice-ro.sock')
  reader.on('error', () => reader.close())
  reader.listen(viewPath, () => {
    try {
      chmodSync(viewPath, 0o600)
    } catch {
      reader.close()
    }
  })
  const beat = setInterval(() => {
    broadcast()
    snapshotForViewers()
  }, 5000)
  function close() {
    clearInterval(beat)
    reader.close()
    for (const viewer of viewers) {
      viewer.destroy()
    }
    drop()
    listener.close()
  }
  listener.on('error', close)
  listener.listen(path, () => {
    try {
      chmodSync(path, 0o600)
    } catch {
      close()
    }
  })
  return {
    path,
    listener,
    close,
    drop,
    get hasOwner() {
      return !!state
    },
    publish(next: Snapshot) {
      if (state && state.owner !== next.owner) {
        revoke()
      }
      if (next.mode !== 'ptt' || next.muted) {
        clearTimeout(deadline)
        deadline = undefined
      }
      state = next
      broadcast()
      snapshotForViewers()
    },
    levels(owner: string, mic: number | null, assistant: number | null) {
      if (!viewers.size || !state?.active || owner !== state.owner) {
        return
      }
      const level = (n: number | null) =>
        n !== null && Number.isFinite(n) ? Math.round(Math.max(0, Math.min(1, n)) * 1000) / 1000 : null
      const line =
        JSON.stringify({
          v: 1,
          type: 'levels',
          mic: state.muted || !state.mic ? 0 : level(mic),
          assistant: state.voice ? level(assistant) : 0
        }) + '\n'
      for (const viewer of viewers) {
        if (!viewer.writableNeedDrain) {
          writeView(viewer, line)
        }
      }
    }
  }
}
