import { expect, test, vi } from 'vitest'

import { Captions, CaptureGate, shortSpeech } from './local-voice'

test('only the speech path gets a short lead; written result survives live paraphrase and timeout', () => {
  const c = new Captions()
  const text = 'Tests passed.\n\n' + 'Details. '.repeat(900)
  expect(shortSpeech(text)).toBe('Tests passed.')
  c.written(text)
  c.live('model', 'all good')
  c.expire()
  expect(c.reply).toBe(text)
  c.heard('next')
  expect(c.reply).toBe('')
})

test.each(['live', 'chained'])('%s: mute stops tracks and fences pending opens', async () => {
  const gate = new CaptureGate()
  const track = { enabled: true, stop: vi.fn(), readyState: 'live' }
  const stream = { getAudioTracks: () => [track] } as unknown as MediaStream
  await gate.open(async () => stream)
  const pending = gate.open(async () => stream)
  gate.close()
  await expect(pending).rejects.toThrow()
  expect(track.enabled).toBe(false)
  expect(track.stop).toHaveBeenCalled()
  const next = vi.fn(async () => stream)
  await expect(gate.open(next)).rejects.toThrow()
  expect(next).not.toHaveBeenCalled()
})

test('GPT-Live corrections replace the prior caption, chained takes replace hypotheses', () => {
  const c = new Captions()
  c.live('one', 'Hello')
  c.live('one', ' there')
  expect(c.reply).toBe('Hello there')
  c.cut('one', 'Hello')
  expect(c.reply).toBe('Hello')
  c.heard('check')
  c.heard('check this')
  expect(c.transcript).toBe('check this')
  expect(c.reply).toBe('')
  c.answer('Done.\nMore detail')
  expect(c.reply).toBe('Done.\nMore detail')
  expect(c.transcript).toBe('check this')
  const long = 'word '.repeat(300)
  c.heard(long)
  c.answer(long)
  expect(c.transcript).toBe(long)
  expect(c.reply).toBe(long)
})
