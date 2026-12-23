// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

import { Captions, capture } from '@/lib/local-voice'
import { $localVoice } from '@/store/local-voice'

import type { Command } from '../../../../../electron/local-voice'

import { useLocalVoice } from './use-local-voice'

vi.mock('@/store/wake-word', () => ({
  $wakeWord: { get: () => ({ listening: true }) },
  pauseWakeWord: vi.fn(async () => {}),
  resumeWakeAfterVoice: vi.fn(async () => {}),
  wakeIsArmed: () => true,
  stopClientCapture: vi.fn(),
  toggleWakeWord: vi.fn()
}))
vi.mock('@/lib/wake-indicator', () => ({ $wakeDetectedCount: { listen: () => () => {} } }))
afterEach(() => {
  sessionStorage.clear()
  $localVoice.set(false)
  capture.allow()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test.each([true, false])('live=%s: share one call, gate audio, invalidate ownership', async live => {
  vi.useFakeTimers()
  let send!: (c: Command) => void
  const publish = vi.fn()
  vi.stubGlobal('hermesDesktop', {
    localVoice: {
      enable: vi.fn(),
      publish,
      listen: (fn: typeof send) => {
        send = fn
        return () => {}
      }
    }
  })
  $localVoice.set(true)
  const captions = new Captions()
  const call = {
    status: 'listening',
    muted: false,
    wordsStore: { get: () => 'partial' },
    toggleMute: vi.fn(),
    stopTurn: vi.fn()
  }
  const start = vi.fn(),
    end = vi.fn()
  const view = {
    main: true,
    scope: 'a',
    active: false,
    live,
    engine: live ? 'gpt-live' : 'voice-chat',
    agent: 'atlas',
    thread: true,
    disabled: false,
    start,
    end,
    cancel: vi.fn(),
    conversation: call,
    tool: () => null,
    answer: () => undefined,
    captions
  }
  const hook = renderHook(useLocalVoice, { initialProps: view })
  try {
    const owner = publish.mock.calls[0][0].owner
    send({ owner, cmd: 'ptt', value: true })
    expect(start).toHaveBeenCalledOnce()
    const track = { enabled: true, readyState: 'live', stop: vi.fn() }
    await capture.open(async () => ({ getAudioTracks: () => [track] }) as unknown as MediaStream)
    hook.rerender({ ...view, active: true })
    vi.advanceTimersByTime(130)
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ mic: true, transcript: 'partial', engine: view.engine, agent: 'atlas', active: true })
    )
    send({ owner, cmd: 'ptt', value: false })
    expect(call.stopTurn).toHaveBeenCalledTimes(live ? 0 : 1)
    expect(track.enabled).toBe(false)
    send({ owner, cmd: 'ptt', value: true })
    expect(track.enabled).toBe(true)
    send({ owner, cmd: 'mute', value: true })
    send({ owner, cmd: 'ptt', value: true })
    send({ owner, cmd: 'mode', value: 'conversation' })
    expect(track.enabled).toBe(false)
    expect(capture.live).toBe(false)
    hook.rerender({ ...view, scope: 'b' })
    expect(track.stop).toHaveBeenCalled()
    send({ owner, cmd: 'ptt', value: true })
    expect(start).toHaveBeenCalledOnce()
  } finally {
    hook.unmount()
  }
})

test('a held press expires even if the permission grant arrives late', async () => {
  vi.useFakeTimers()
  capture.sharing = true
  const stop = vi.fn()
  try {
    capture.arm()
    const pending = capture.open(
      async () => ({ getAudioTracks: () => [{ enabled: true, stop }] }) as unknown as MediaStream
    )
    vi.advanceTimersByTime(60000)
    await expect(pending).rejects.toThrow('revoked')
    expect(stop).toHaveBeenCalledOnce()
  } finally {
    capture.sharing = false
  }
})

test.each(['GPT-Live', 'chained', 'wake', 'released then conversation', 'held', 'cancel', 'off', 'lock'])(
  '%s: only a held press has a deadline; manual restart fences old grants',
  async scenario => {
    vi.useFakeTimers()
    let send!: (c: Command) => void
    const publish = vi.fn(),
      end = vi.fn()
    vi.stubGlobal('hermesDesktop', {
      localVoice: {
        enable: vi.fn(),
        publish,
        listen: (fn: typeof send) => {
          send = fn
          return () => {}
        }
      }
    })
    $localVoice.set(true)
    const view = {
      main: true,
      scope: 'a',
      active: false,
      live: scenario !== 'chained',
      thread: true,
      disabled: false,
      start: vi.fn(),
      end,
      cancel: vi.fn(),
      conversation: {
        status: 'listening',
        muted: false,
        wordsStore: { get: () => '' },
        toggleMute: vi.fn(),
        stopTurn: vi.fn()
      },
      tool: () => null,
      answer: () => undefined,
      captions: new Captions()
    }
    const hook = renderHook(useLocalVoice, { initialProps: view })
    const owner = publish.mock.calls[0][0].owner
    const track = { enabled: true, readyState: 'live', stop: vi.fn() }
    const open = () => capture.open(async () => ({ getAudioTracks: () => [track] }) as unknown as MediaStream)
    try {
      const ptt = ['held', 'released then conversation'].includes(scenario)
      if (ptt) {
        send({ owner, cmd: 'ptt', value: true })
      } else {
        send({ owner, cmd: 'mode', value: scenario === 'wake' ? 'wake' : 'conversation' })
      }
      await open()
      if (scenario !== 'wake') {
        hook.rerender({ ...view, active: true })
      }
      end.mockClear()
      vi.advanceTimersByTime(59999)
      expect(capture.live).toBe(true)
      if (scenario === 'released then conversation') {
        send({ owner, cmd: 'ptt', value: false })
        send({ owner, cmd: 'mode', value: 'conversation' })
      }
      if (['held', 'cancel', 'off', 'lock'].includes(scenario)) {
        const pending = open()
        if (scenario === 'held') {
          vi.advanceTimersByTime(1)
        } else if (scenario === 'off') {
          send({ owner, cmd: 'mode', value: 'off' })
        } else if (scenario === 'lock') {
          send({ owner: '*', cmd: 'lock' })
          capture.desktopStart(view.start)
          expect(view.start).toHaveBeenCalledOnce()
          send({ owner: '*', cmd: 'unlock' })
        } else {
          send({ owner, cmd: 'cancel' })
        }
        expect(capture.live).toBe(false)
        hook.rerender(view)
        capture.desktopStart(view.start)
        await expect(pending).rejects.toThrow('revoked')
        const fresh = { enabled: true, readyState: 'live', stop: vi.fn() }
        await capture.open(async () => ({ getAudioTracks: () => [fresh] }) as unknown as MediaStream)
        expect(capture.live).toBe(true)
        expect(view.start).toHaveBeenCalledTimes(2)
      } else {
        vi.advanceTimersByTime(240001)
        expect(end).not.toHaveBeenCalled()
        expect(capture.live).toBe(true)
        expect(publish).toHaveBeenLastCalledWith(
          expect.objectContaining({ mode: scenario === 'wake' ? 'ptt' : 'conversation', mic: scenario !== 'wake' })
        )
      }
    } finally {
      hook.unmount()
    }
  }
)

test('held PTT expires even without a renderer update', async () => {
  vi.useFakeTimers()
  capture.sharing = true
  capture.arm()
  const stop = vi.fn()
  try {
    await capture.open(
      async () => ({ getAudioTracks: () => [{ enabled: true, readyState: 'live', stop }] }) as unknown as MediaStream
    )
    vi.advanceTimersByTime(60000)
    expect(stop).toHaveBeenCalledOnce()
    expect(capture.allowed).toBe(false)
  } finally {
    capture.sharing = false
  }
})
