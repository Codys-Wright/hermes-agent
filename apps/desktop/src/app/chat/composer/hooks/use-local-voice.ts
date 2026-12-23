import { randomUuid } from '@hermes/shared'
import { useStore } from '@nanostores/react'
import { useLayoutEffect, useRef } from 'react'

import { type Captions, capture } from '@/lib/local-voice'
import { $localVoice } from '@/store/local-voice'
import { $wakeWord, pauseWakeWord, resumeWakeAfterVoice, stopClientCapture, wakeIsArmed } from '@/store/wake-word'

import type { Snapshot } from '../../../../../electron/local-voice'

interface View {
  main: boolean
  scope: string | null
  active: boolean
  live: boolean
  engine?: string
  agent?: string
  thread: boolean
  disabled: boolean
  busy?: boolean
  start: () => void
  end: () => void
  cancel: () => void
  conversation: {
    status: string
    muted: boolean
    wordsStore: { get(): string }
    micReading?: () => number | null
    assistantLevel?: () => number | null
    toggleMute(): void
    stopTurn(): void
  }
  tool: () => string | null
  answer: () => { id: string; text: string } | undefined
  captions: Captions
}

// v1 ptt means Ready. Wake is an independent Hermes preference, never a
// competing input mode. Only an explicit Off persists across controllers.
export function useLocalVoice(view: View) {
  const enabled = useStore($localVoice) && view.main
  const latest = useRef(view)
  useLayoutEffect(() => {
    latest.current = view
  })
  useLayoutEffect(() => {
    const api = window.hermesDesktop?.localVoice
    if (!enabled || !api) {
      return
    }
    const owner = randomUuid()
    const captions = latest.current.captions
    const voiceKey = 'desktop.localVoice.speak'
    const muteKey = 'desktop.localVoice.mute'
    const offKey = 'desktop.localVoice.off'
    let voice = localStorage.getItem(voiceKey) !== 'off'
    let off = sessionStorage.getItem(offKey) === 'on'
    let muted = sessionStorage.getItem(muteKey) === 'on'
    let detached = false
    let held = false
    let released = 0
    let settling = 0
    let progressed = false
    let wasActive = false
    let closing = false
    let previous = latest.current.answer()?.id
    let submitted = captions.submissions
    let task: string | undefined
    let wasBusy = false
    let taskRan = false
    let engine = latest.current.engine
    let notice = ''
    let until = 0
    let last = ''
    let lastTime = 0
    capture.sharing = true
    capture.muted = muted

    function pause() {
      capture.pauseWake()
      stopClientCapture()
      if ($wakeWord.get().listening) {
        void pauseWakeWord().catch(() => {})
      }
    }
    function ready() {
      if (off || muted || capture.locked || detached || closing || held || released || latest.current.active) {
        return
      }
      capture.allow()
      if (capture.wakeBlocked) {
        capture.wakeBlocked = false
        void resumeWakeAfterVoice().catch(() => {})
      }
    }
    function hangup() {
      held = false
      released = settling = 0
      wasActive = false
      closing = latest.current.active
      capture.close()
      pause()
      latest.current.end()
      ready()
    }
    capture.expired = hangup
    if (muted || off || capture.locked) {
      hangup()
    } else {
      ready()
    }
    api.enable(true)

    function publish() {
      const current = latest.current
      const call = current.conversation
      const now = Date.now()
      if (closing && !current.active) {
        closing = false
        ready()
      }
      let active = current.active && !closing && !capture.revoked
      if (active && !wasActive && !held && !released) {
        pause()
        captions.heard('')
      }
      if (wasActive && !active) {
        hangup()
      }
      wasActive = active
      // A voice submission can outlive media teardown. Never mirror a new
      // unrelated text turn just because its composer is mounted.
      const busy = !!current.busy
      const answer = current.answer()
      if (active) {
        engine = current.engine
      }
      if (submitted !== captions.submissions || (active && busy && !wasBusy)) {
        submitted = captions.submissions
        task = randomUuid()
        taskRan = false
      } else if (busy && !wasBusy && taskRan) {
        // A stopped or failed turn may never have produced a final message.
        task = undefined
      }
      if (task && busy) {
        taskRan = true
      }
      if (busy && !wasBusy && captions.result) {
        captions.heard('')
      }
      wasBusy = busy
      if (!busy && answer && answer.id !== previous && (task || active) && answer.text.trim()) {
        captions.written(answer.text)
        task = undefined
      }
      if (answer && !busy) {
        previous = answer.id
      }
      const working = !!task && busy
      const tool = working ? current.tool() || '' : ''
      captions.expire()
      // Release closes the audio gate immediately. Leave the transport alive
      // through STT, the agent and playback. A silent take has no status edge.
      if (released && active) {
        const idle = call.status === 'listening' || call.status === 'idle'
        if (!idle || busy || captions.reply) {
          progressed = true
        }
        if (!idle || busy) {
          settling = 0
        } else if (!settling) {
          settling = now
        }
        if (idle && !busy && now - settling >= (progressed ? 1400 : 8000)) {
          hangup()
          active = false
        }
      }
      const words = active ? call.wordsStore.get() : ''
      const showing = active || working || !!captions.reply
      const snapshot: Snapshot = {
        owner,
        controls: true,
        working,
        task: working ? task : undefined,
        busy: current.disabled || busy,
        result: captions.result,
        notice: now < until ? notice : '',
        mode: active && !held && !released ? 'conversation' : off ? 'off' : 'ptt',
        wakeArmed: !active && !capture.wakeBlocked && wakeIsArmed(),
        voice,
        thread: current.thread,
        muted: muted || (active && call.muted),
        mic: active && capture.live && capture.allowed && !call.muted,
        state: working ? 'working' : captions.error ? 'error' : active ? call.status : 'idle',
        active,
        engine: showing ? engine : undefined,
        agent: current.agent?.slice(0, 80),
        transcript: showing ? (words || captions.transcript).slice(-4096) : '',
        reply: working ? '' : captions.reply,
        error: captions.error,
        tool: tool.slice(0, 80)
      }
      const key = JSON.stringify(snapshot)
      if (key !== last || now - lastTime > 2000) {
        last = key
        lastTime = now
        api?.publish(snapshot)
      }
    }
    const unlisten = api.listen(command => {
      const { cmd, value } = command
      if (
        command.owner !== owner &&
        !(command.owner === '*' && ['lock', 'unlock', 'revoke', 'connected'].includes(cmd))
      ) {
        return
      }
      const current = latest.current
      const call = current.conversation
      if (
        cmd === 'lock' ||
        cmd === 'revoke' ||
        cmd === 'hangup' ||
        cmd === 'cancel' ||
        cmd === 'mode' ||
        (cmd === 'ptt' && value) ||
        (cmd === 'mute' && value)
      ) {
        capture.routeEpoch++
      }
      if (cmd === 'lock' || cmd === 'unlock') {
        capture.locked = cmd === 'lock'
        if (capture.locked) {
          hangup()
        } else {
          detached = false
          ready()
        }
        last = ''
      } else if (capture.locked) {
        return
      } else if (cmd === 'connected') {
        detached = false
        ready()
        last = ''
      } else if (cmd === 'revoke') {
        detached = true
        hangup()
      } else if (cmd === 'hangup' || cmd === 'cancel') {
        hangup()
      } else if (cmd === 'stopTask') {
        if (task && current.busy && command.task === task) {
          current.cancel()
        }
      } else if (cmd === 'dismiss') {
        captions.heard('')
      } else if (cmd === 'voice') {
        voice = value === true
        localStorage.setItem(voiceKey, voice ? 'on' : 'off')
      } else if (cmd === 'mute') {
        muted = value === true
        capture.muted = muted
        sessionStorage.setItem(muteKey, muted ? 'on' : 'off')
        if (muted && (held || released)) {
          hangup()
        } else if (current.active && !closing) {
          if (call.muted !== muted) {
            call.toggleMute()
          }
          capture.gate(!muted)
        } else if (muted) {
          capture.close()
          pause()
        } else {
          ready()
        }
      } else if (cmd === 'mode' && value !== 'conversation') {
        off = value === 'off'
        sessionStorage.setItem(offKey, off ? 'on' : 'off')
        if (off || current.active || held || released) {
          hangup()
        } else {
          ready()
        }
      } else if (cmd === 'ptt' && !value && held) {
        held = false
        capture.release()
        capture.gate(false)
        if (!current.active || !['listening', 'speaking', 'thinking', 'transcribing'].includes(call.status)) {
          hangup()
        } else {
          released = Date.now()
          settling = 0
          progressed = false
          if (!current.live && call.status === 'listening') {
            call.stopTurn()
          }
        }
      } else if (cmd === 'mode' || (cmd === 'ptt' && value && !held)) {
        const reason =
          off && cmd === 'ptt'
            ? 'Voice is off'
            : muted || call.muted
              ? 'Microphone muted'
              : current.disabled || current.busy || closing || detached
                ? 'Composer busy'
                : ''
        if (reason) {
          notice = reason
          until = Date.now() + 2400
        } else {
          off = false
          sessionStorage.removeItem(offKey)
          held = cmd === 'ptt'
          released = settling = until = 0
          pause()
          capture.release()
          capture.allow()
          if (held) {
            capture.arm()
          }
          captions.heard('')
          if (!current.active) {
            current.start()
          }
        }
      }
      publish()
    })
    const timer = window.setInterval(publish, 120)
    const meter = window.setInterval(() => {
      const { active, conversation: call } = latest.current
      if (!active || closing || capture.revoked || capture.locked || !api.levels) {
        return
      }
      const mic = muted || call.muted || !capture.allowed || !capture.live ? 0 : (call.micReading?.() ?? null)
      api.levels(owner, mic, voice ? (call.assistantLevel?.() ?? null) : 0)
    }, 40)
    publish()
    return () => {
      clearInterval(meter)
      clearInterval(timer)
      unlisten()
      detached = true
      hangup()
      captions.heard('')
      capture.sharing = false
      capture.expired = () => {}
      if (!$localVoice.get()) {
        capture.allow()
        capture.wakeBlocked = false
        void resumeWakeAfterVoice().catch(() => {})
      }
      api.enable(false)
    }
  }, [enabled, view.scope])
}
