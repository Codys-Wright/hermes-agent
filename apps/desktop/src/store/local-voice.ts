import { atom } from 'nanostores'

const key = 'desktop.localVoice.v1'
export const $localVoice = atom(
  typeof window !== 'undefined' && !!window.hermesDesktop?.localVoice && window.localStorage.getItem(key) === 'on'
)
export function setLocalVoice(on: boolean) {
  window.localStorage.setItem(key, on ? 'on' : 'off')
  $localVoice.set(on)
}
