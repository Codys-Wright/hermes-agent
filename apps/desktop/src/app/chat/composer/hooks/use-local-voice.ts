import { randomUuid } from '@hermes/shared'
import { useStore } from '@nanostores/react'
import { useLayoutEffect, useRef } from 'react'

import { type Captions, capture } from '@/lib/local-voice'
import { $wakeDetectedCount } from '@/lib/wake-indicator'
import { $localVoice } from '@/store/local-voice'
import { $wakeWord, pauseWakeWord, resumeWakeAfterVoice, stopClientCapture, toggleWakeWord } from '@/store/wake-word'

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
  start: () => void
  end: () => void
  cancel: () => void
  conversation: {
    status: string
    muted: boolean
    wordsStore: { get(): string }
    toggleMute(): void
    stopTurn(): void
  }
  tool: () => string | null
  answer: () => { id: string; text: string } | undefined
  captions: Captions
}

// The bridge gets a generation, not a session id. Never retarget a queued
// command on a different chat. The existing composer owns both engines.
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
    let voice = localStorage.getItem(voiceKey) !== 'off'
    let mode: Snapshot['mode'] = $wakeWord.get().listening ? 'wake' : latest.current.active ? 'conversation' : 'ptt'
    let held = false
    const muteKey = 'desktop.localVoice.mute'
    let muted = sessionStorage.getItem(muteKey) === 'on'
    if (muted) {
      capture.gate(false)
    }
    let started = false
    let wakeUntil = 0
    let previous = latest.current.answer()?.id
    let last = ''
    let lastTime = 0
    capture.sharing = true
    capture.muted = muted
    api.enable(true)
    function shut() {
      held = started = false
      mode = 'off'
      capture.close()
      stopClientCapture()
      if ($wakeWord.get().listening) {
        void pauseWakeWord().catch(() => {})
      }
      latest.current.end()
      captions.heard('')
    }
    capture.expired = shut
    function publish() {
      const current = latest.current
      const call = current.conversation
      const active = current.active && !capture.revoked
      if (active && !started && mode !== 'wake') {
        mode = 'conversation'
      }
      if (active) {
        started = true
      }
      if (!active && started && !held) {
        started = false
        if (mode === 'conversation') {
          mode = 'ptt'
        }
      }
      const words = active ? call.wordsStore.get() : ''
      const tool = active ? current.tool() || '' : ''
      const answer = active ? current.answer() : undefined
      if (answer && answer.id !== previous) {
        previous = answer.id
        captions.answer(answer.text)
      }
      captions.expire()
      const now = Date.now()
      const snapshot: Snapshot = {
        owner,
        mode,
        voice,
        thread: current.thread,
        muted: muted || (active && call.muted),
        mic: capture.live,
        state: captions.error
          ? 'error'
          : tool
            ? 'working'
            : now < wakeUntil
              ? 'listening'
              : active
                ? call.status
                : 'idle',
        active,
        engine: active || captions.reply ? current.engine : undefined,
        agent: active || captions.reply ? current.agent?.slice(0, 80) : undefined,
        transcript: active || captions.reply ? (words || captions.transcript).slice(-4096) : '',
        reply: captions.reply,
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
      if (command.owner !== owner && !(command.owner === '*' && ['lock', 'unlock', 'revoke'].includes(command.cmd))) {
        return
      }
      const current = latest.current
      const call = current.conversation
      const { cmd, value } = command
      if (cmd === 'lock' || cmd === 'unlock') {
        capture.locked = cmd === 'lock'
        if (capture.locked) {
          shut()
        } else if (capture.revoked) {
          mode = 'ptt'
        }
        last = ''
      } else if (capture.locked) {
        return
      } else if (cmd === 'revoke' || cmd === 'cancel') {
        if (cmd === 'cancel' && current.active) {
          current.cancel()
        }
        shut()
        if (cmd === 'cancel') {
          mode = 'ptt'
        }
      } else if (cmd === 'voice') {
        voice = value === true
        localStorage.setItem(voiceKey, voice ? 'on' : 'off')
      } else if (cmd === 'mute') {
        muted = value === true
        capture.muted = muted
        sessionStorage.setItem(muteKey, muted ? 'on' : 'off')
        if (current.active && call.muted !== muted) {
          call.toggleMute()
        }
        if (muted) {
          held = false
          capture.release()
          capture.gate(false)
          stopClientCapture()
          if ($wakeWord.get().listening) {
            void pauseWakeWord().catch(() => {})
          }
        } else if (mode !== 'off') {
          capture.gate(mode !== 'ptt')
          if (mode === 'wake') {
            void resumeWakeAfterVoice()
          }
        }
      } else if (cmd === 'mode' && typeof value === 'string') {
        if (value === 'off') {
          shut()
        } else if (!muted && !call.muted) {
          if (value === 'ptt') {
            shut()
            mode = value
          } else if (value === 'wake') {
            shut()
            mode = value
            capture.allow()
            if ($wakeWord.get().listening) {
              void resumeWakeAfterVoice()
            } else {
              void toggleWakeWord()
            }
          } else if (!current.disabled || current.active) {
            held = false
            capture.release()
            mode = value
            capture.allow()
            if (!current.active) {
              current.start()
            }
          }
        }
      } else if (cmd === 'ptt' && mode === 'ptt') {
        if (value && !held && !muted && !call.muted && (!current.disabled || current.active)) {
          held = started = true
          captions.heard('')
          capture.allow()
          capture.arm()
          if (!current.active) {
            current.start()
          }
        } else if (!value && held) {
          held = false
          capture.release()
          capture.gate(false)
          if (!current.active || !captureReady(call.status, current.live)) {
            shut()
            mode = 'ptt'
          } else if (!current.live) {
            call.stopTurn()
          }
        }
      }
      publish()
    })
    const unwatch = $wakeDetectedCount.listen(() => {
      if (mode === 'wake' && !muted) {
        wakeUntil = Date.now() + 500
        publish()
      }
    })
    const timer = window.setInterval(publish, 120)
    publish()
    return () => {
      clearInterval(timer)
      unwatch()
      unlisten()
      shut()
      capture.sharing = false
      capture.expired = () => {}
      if (!$localVoice.get()) {
        capture.allow()
      }
      api.enable(false)
    }
  }, [enabled, view.scope])
}

function captureReady(status: string, live: boolean) {
  return status === 'listening' || (live && status === 'speaking')
}
