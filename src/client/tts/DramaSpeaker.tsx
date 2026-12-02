import type { ReactNode } from 'react'
import { NARRATOR_SPEAKER_KEY } from '../../shared/wire.js'
import { useCopy } from '../copy/index.js'
import type { Translate } from '../copy/index.js'
import type { TtsPlayerState } from './listen-session.js'

export function speakerName(t: Translate, key: string, name: string): string {
  return key === NARRATOR_SPEAKER_KEY ? t('tts.drama.narrator') : name
}

export function SpeakerMark({ speakerKey, name, color }: { speakerKey: string; name: string; color: string }): ReactNode {
  const t = useCopy()
  return <span className="novel-drama-speaker">
    <span aria-hidden="true" className="novel-drama-dot" style={{ backgroundColor: /^#[0-9a-f]{6}$/iu.test(color) ? color : undefined }} />
    <span>{speakerName(t, speakerKey, name)}</span>
  </span>
}

export function DramaPlaybackNotice({ state }: { state: TtsPlayerState }): ReactNode {
  const t = useCopy()
  if (state.listenMode !== 'drama') return null
  if (state.dramaStatus === 'error') return <span className="novel-drama-notice" role="status">{t('tts.drama.error')}</span>
  if (state.loading && state.activeSpeaker === null) return <span className="novel-drama-notice" role="status">{t('tts.drama.preparing')}</span>
  if (state.activeSpeaker === null) return null
  const { speakerKey, roleName, roleColor } = state.activeSpeaker
  return <SpeakerMark speakerKey={speakerKey} name={roleName} color={roleColor} />
}
