// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

import { Captions, capture } from '@/lib/local-voice'
import { $localVoice } from '@/store/local-voice'

import type { Command } from '../../../../../electron/local-voice'

import { useLocalVoice } from './use-local-voice'

vi.mock('@/store/wake-word', () => ({ $wakeWord: { get: () => ({ listening: false }) }, stopClientCapture: vi.fn() }))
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
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ mic: true, transcript: 'partial' }))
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
    capture.arm(true)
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

test('60 second lease expires even without a renderer update', async () => {
  vi.useFakeTimers()
  capture.sharing = true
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
