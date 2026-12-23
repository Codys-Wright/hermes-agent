import { atom } from 'nanostores'

import { capture } from '@/lib/local-voice'

const pauseKey = 'desktop.localVoice.longPause'
export const $longPause = atom(
  typeof window !== 'undefined' && !!window.hermesDesktop?.localVoice && window.localStorage.getItem(pauseKey) === 'on'
)
export function setLongPause(on: boolean) {
  window.localStorage.setItem(pauseKey, on ? 'on' : 'off')
  $longPause.set(on)
}
export const extraPauseMs = () => (capture.sharing && $longPause.get() ? 1000 : 0)

const key = 'desktop.localVoice.v1'
export const $localVoice = atom(
  typeof window !== 'undefined' && !!window.hermesDesktop?.localVoice && window.localStorage.getItem(key) === 'on'
)
export function setLocalVoice(on: boolean) {
  window.localStorage.setItem(key, on ? 'on' : 'off')
  $localVoice.set(on)
}
