// Keep the extra capture lease in memory only. Late permission grants must
// not resurrect a microphone after a disconnect, mute or owner switch.
export class CaptureGate {
  private epoch = 0
  private blocked = false
  private held = false
  private readonly tracks = new Set<MediaStreamTrack>()
  private timer?: ReturnType<typeof setTimeout>
  sharing = false
  expired = () => {}

  get revoked() {
    return this.blocked
  }

  get allowed() {
    return !this.blocked && !this.held
  }

  get live() {
    return [...this.tracks].some(t => t.enabled && t.readyState === 'live')
  }

  async open(acquire: () => Promise<MediaStream>) {
    if (this.blocked) {
      throw new Error('Voice input off')
    }
    const epoch = this.epoch
    const media = await acquire()
    for (const track of media.getAudioTracks?.() ?? []) {
      if (epoch !== this.epoch || this.blocked) {
        track.enabled = false
        track.stop()
      } else {
        if (this.held) {
          track.enabled = false
        }
        this.tracks.add(track)
      }
    }
    if (epoch !== this.epoch || this.blocked) {
      throw new Error('Voice input revoked')
    }
    for (const track of this.tracks) {
      if (track.readyState === 'ended') {
        this.tracks.delete(track)
      }
    }
    return media
  }

  locked = false
  muted = false

  // Only explicit UI gestures may reopen after revocation. Keep the epoch:
  // permissions requested by the old call must still be discarded.
  desktopStart(start: () => void) {
    if (this.sharing) {
      if (this.locked || this.muted) {
        return
      }
      if (!this.allowed) {
        this.allow()
      }
    }
    start()
  }

  release() {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  arm() {
    if (!this.sharing || this.timer) {
      return
    }
    this.timer = setTimeout(() => {
      this.close()
      this.expired()
    }, 60000)
  }

  gate(enabled: boolean) {
    if (this.blocked) {
      return
    }
    this.held = !enabled
    for (const track of this.tracks) {
      track.enabled = enabled
    }
  }

  allow() {
    this.blocked = false
    this.gate(true)
  }

  close() {
    this.epoch++
    this.blocked = true
    this.release()
    for (const track of this.tracks) {
      track.enabled = false
      track.stop()
    }
    this.tracks.clear()
  }
}

export class Captions {
  reply = ''
  transcript = ''
  error = ''
  private item?: string
  private until = 0
  heard(text: string) {
    this.transcript = text.slice(-320)
    this.reply = this.error = ''
    this.item = undefined
  }
  answer(text: string) {
    this.reply = text.trimStart().split(/\r?\n/)[0].slice(0, 180)
    this.transcript = ''
    this.until = Date.now() + 15000
  }
  live(item: string | undefined, text: string) {
    this.answer((item === this.item ? this.reply : '') + text)
    this.item = item
  }
  cut(item: string, heard: string) {
    if (item === this.item) {
      this.answer(heard)
    }
  }
  expire() {
    if (Date.now() > this.until) {
      this.reply = ''
    }
  }
}

export const capture = new CaptureGate()
export const voiceInput = (constraints: MediaStreamConstraints) =>
  capture.open(() => navigator.mediaDevices.getUserMedia(constraints))
