// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

import { Captions, capture } from '@/lib/local-voice'
import { $localVoice } from '@/store/local-voice'
import { resumeWakeAfterVoice, stopClientCapture } from '@/store/wake-word'

import type { Command, Snapshot } from '../../../../../electron/local-voice'

import { useLocalVoice } from './use-local-voice'

vi.mock('@/store/wake-word', () => ({
  $wakeWord: { get: () => ({ listening: true }) },
  wakeIsArmed: () => true,
  pauseWakeWord: vi.fn(async () => {}),
  resumeWakeAfterVoice: vi.fn(async () => {}),
  stopClientCapture: vi.fn()
}))
vi.mock('@/lib/wake-indicator', () => ({ $wakeDetectedCount: { listen: () => () => {} } }))
afterEach(() => {
  cleanup()
  sessionStorage.clear()
  localStorage.clear()
  $localVoice.set(false)
  capture.allow()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
function mount(live = true) {
  vi.useFakeTimers()
  let receive!: (c: Command) => void
  let snapshot!: Snapshot
  const levels = vi.fn()
  vi.stubGlobal('hermesDesktop', {
    localVoice: {
      levels,
      enable: vi.fn(),
      publish: (s: Snapshot) => {
        snapshot = s
      },
      listen: (fn: typeof receive) => {
        receive = fn
        return () => {}
      }
    }
  })
  $localVoice.set(true)
  const view = {
    main: true,
    scope: 'a',
    active: false,
    live,
    thread: true,
    disabled: false,
    busy: false,
    start: vi.fn(),
    end: vi.fn(),
    cancel: vi.fn(),
    agent: 'atlas',
    engine: live ? 'gpt-live' : 'voice-chat',
    conversation: {
      status: 'listening',
      muted: false,
      wordsStore: { get: () => '' },
      toggleMute: vi.fn(),
      stopTurn: vi.fn()
    },
    tool: () => null,
    answer: vi.fn<() => { id: string; text: string } | undefined>(),
    captions: new Captions()
  }
  const hook = renderHook(useLocalVoice, { initialProps: view })
  const tick = (ms = 240) => {
    hook.rerender({ ...view })
    vi.advanceTimersByTime(ms)
    return snapshot
  }
  const send = (cmd: Command['cmd'], value?: Command['value']) =>
    receive({ owner: snapshot.owner, cmd, value, task: snapshot.task })
  return { view, tick, send, levels }
}

test.each([true, false])('live=%s: active levels only; mute clamps the mic, not the assistant', async live => {
  const { view, tick, send, levels } = mount(live)
  tick(1000)
  expect(levels).not.toHaveBeenCalled()
  send('mode', 'conversation')
  await capture.open(
    async () =>
      ({ getAudioTracks: () => [{ enabled: true, readyState: 'live', stop: vi.fn() }] }) as unknown as MediaStream
  )
  Object.assign(view.conversation, { micReading: () => 0.25, assistantLevel: () => 0.73 })
  view.active = true
  tick(1000)
  expect(levels).toHaveBeenCalledTimes(25)
  expect(levels).toHaveBeenLastCalledWith(expect.any(String), 0.25, 0.73)
  send('mute', true)
  tick(80)
  expect(levels).toHaveBeenLastCalledWith(expect.any(String), 0, 0.73)
  send('hangup')
  levels.mockClear()
  tick(500)
  expect(levels).not.toHaveBeenCalled()
})

test.each(['idle', 'held', 'call', 'off'])(
  'shell restart from %s fences capture and never restores Talk',
  async state => {
    const { view, tick, send } = mount()
    expect(tick()).toMatchObject({ mode: 'ptt', wakeArmed: true })
    if (state === 'off') {
      send('mode', 'off')
    }
    if (state === 'held' || state === 'call') {
      if (state === 'held') {
        send('ptt', true)
      } else {
        send('mode', 'conversation')
      }
      view.active = true
      tick()
      await capture.open(
        async () =>
          ({ getAudioTracks: () => [{ enabled: true, readyState: 'live', stop: vi.fn() }] }) as unknown as MediaStream
      )
    }
    send('revoke')
    expect(capture.live).toBe(false)
    view.active = false
    tick()
    send('connected')
    expect(tick()).toMatchObject({ mode: state === 'off' ? 'off' : 'ptt', wakeArmed: state !== 'off', active: false })
    expect(view.cancel).not.toHaveBeenCalled()
    send('ptt', true)
    expect(view.start).toHaveBeenCalledTimes(state === 'off' ? 0 : state === 'idle' ? 1 : 2)
  }
)

test.each([true, false])('live=%s: PTT releases to wake after the turn', live => {
  const { view, tick, send } = mount(live)
  send('ptt', true)
  view.active = true
  expect(tick().wakeArmed).toBe(false)
  expect(stopClientCapture).toHaveBeenCalled()
  send('ptt', false)
  view.busy = true
  view.conversation.status = 'thinking'
  tick()
  view.busy = false
  view.conversation.status = 'listening'
  tick(2500)
  expect(view.end).toHaveBeenCalled()
  view.active = false
  expect(tick().wakeArmed).toBe(true)
  expect(resumeWakeAfterVoice).toHaveBeenCalled()
})

test.each([true, false])('live=%s: hangup keeps task and its late written result', live => {
  const { view, tick, send } = mount(live)
  send('mode', 'conversation')
  view.active = true
  view.busy = true
  tick()
  send('hangup')
  expect(view.end).toHaveBeenCalled()
  expect(view.cancel).not.toHaveBeenCalled()
  view.active = false
  view.engine = 'voice-chat'
  expect(tick()).toMatchObject({
    working: true,
    state: 'working',
    agent: 'atlas',
    engine: live ? 'gpt-live' : 'voice-chat'
  })
  view.answer.mockReturnValue({ id: 'new', text: 'Complete written reply.' })
  view.busy = false
  tick()
  view.captions.live('one', 'Short version')
  expect(tick(20000)).toMatchObject({ reply: 'Complete written reply.', result: true })
  send('dismiss')
  expect(tick().reply).toBe('')
})

test('only Stop task interrupts the active task; stale task commands are ignored', () => {
  const { view, tick, send } = mount()
  send('mode', 'conversation')
  view.active = true
  view.busy = true
  tick()
  send('stopTask')
  expect(view.cancel).toHaveBeenCalledOnce()
  expect(view.end).not.toHaveBeenCalled()
  view.busy = false
  tick()
  send('stopTask')
  expect(view.cancel).toHaveBeenCalledOnce()
  send('hangup')
  view.active = false
  view.busy = true
  expect(tick().working).toBe(false)
  view.busy = false
  view.answer.mockReturnValue({ id: 'unrelated', text: 'Private typed reply' })
  expect(tick().reply).toBe('')
})
