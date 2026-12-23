import { useStore } from '@nanostores/react'

import { useI18n } from '@/i18n'
import { $localVoice, $longPause, setLocalVoice, setLongPause } from '@/store/local-voice'
import { $autoSpeakReplies, setAutoSpeakReplies } from '@/store/voice-prefs'

import { ListRow, ToggleRow } from './primitives'
import { SettingsCard } from './settings-card'

type VoiceDesktopRow = 'readAloud' | 'recordingShortcut'

/** Which voice tab each Desktop-only row belongs to: the read-aloud switch introduces the
 *  text-to-speech settings (its copy points at "Read Responses Aloud" below it), the recording
 *  shortcut belongs with voice conversation. A page drawn without a tab keeps both. */
const ROWS_BY_SUBPAGE: Record<string, readonly VoiceDesktopRow[]> = {
  conversation: ['recordingShortcut'],
  speech: ['readAloud']
}

const ALL_ROWS: readonly VoiceDesktopRow[] = ['readAloud', 'recordingShortcut']

/** Desktop's own rows on app Settings → Voice, each on its own tab rather than repeated above
 *  every tab's settings. */
export function VoiceDesktopRows({ subpage }: { subpage?: string }) {
  const { t } = useI18n()
  const c = t.settings.config
  const sharing = useStore($localVoice)
  const longPause = useStore($longPause)
  const readAloud = useStore($autoSpeakReplies)
  const rows = subpage === undefined ? ALL_ROWS : (ROWS_BY_SUBPAGE[subpage] ?? [])

  if (rows.length === 0) {
    return null
  }

  return (
    <SettingsCard>
      {/* Desktop's own read-aloud switch: the same preference as the composer's toggle, for
          every window and profile. voice.auto_tts below stays the messaging/CLI setting of
          the profile being edited (#119885). */}
      {rows.includes('readAloud') && (
        <ToggleRow
          checked={readAloud}
          description={c.desktopReadAloudDesc}
          label={c.desktopReadAloudTitle}
          onChange={on => void setAutoSpeakReplies(on)}
        />
      )}
      {rows.includes('recordingShortcut') && window.hermesDesktop?.localVoice && (
        <ToggleRow
          checked={sharing}
          description="Local viewers can read captions, replies and audio levels. One app running as you can control the mic and call. A held push-to-talk press stops after 60 seconds."
          label="Share voice with local apps"
          onChange={setLocalVoice}
        />
      )}
      {rows.includes('recordingShortcut') && sharing && (
        <ToggleRow
          checked={longPause}
          description="Wait one extra second for more words before Voice Chat sends a turn or GPT-Live hands it to Hermes. Does not delay GPT-Live’s own speech."
          label="Allow longer pauses"
          onChange={setLongPause}
        />
      )}
      {rows.includes('recordingShortcut') && (
        <ListRow description={c.voiceShortcutHintDesc} title={c.voiceShortcutHintTitle} />
      )}
    </SettingsCard>
  )
}
