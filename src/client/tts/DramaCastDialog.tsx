import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { NARRATOR_SPEAKER_KEY, ROUTES, bodies, queries } from '../../shared/wire.js'
import type { BookCastEdit, BookCastMember, BookCastView, StudioRolesView } from '../../shared/wire.js'
import { apiBinary, apiGet, apiSend } from '../app/api.js'
import { useStore } from '../app/store.js'
import { useCopy } from '../copy/index.js'
import type { CopyKey, Translate } from '../copy/index.js'
import { useDialogContract } from '../ui/dialog.js'
import { SpeakerMark, speakerName } from './DramaSpeaker.js'
import { pauseListening, refreshDramaCast, resumeListening, ttsPlayer } from './player.js'

const PROVIDERS = new Map<string, CopyKey>([
  ['xiaomi', 'tts.drama.providerXiaomi'], ['doubao', 'tts.drama.providerDoubao'], ['fish', 'tts.drama.providerFish'],
  ['breeze', 'tts.drama.providerBreeze'], ['moss', 'tts.drama.providerMoss'],
])

function roleReason(reason: string | undefined, t: Translate): string {
  if (reason === 'api-key-not-configured' || reason === 'api-key-rejected') return t('tts.drama.reasonKey')
  if (reason === 'studio-role-disabled') return t('tts.drama.reasonDisabled')
  if (reason === 'moss-disabled') return t('tts.drama.reasonMoss')
  return t('tts.drama.reasonProvider')
}

interface Audition {
  bookKey: string
  controller: AbortController
  audio: HTMLAudioElement | null
  url: string | null
  resume: boolean
}

function releaseAudition(audition: Audition | null, resume: boolean): void {
  if (audition === null) return
  audition.controller.abort()
  if (audition.audio !== null) {
    audition.audio.onended = null
    audition.audio.onerror = null
    audition.audio.pause()
    audition.audio.removeAttribute('src')
  }
  if (audition.url !== null) URL.revokeObjectURL(audition.url)
  if (resume && audition.resume && ttsPlayer.get().bookKey === audition.bookKey) resumeListening()
}

function CastRow({ member, catalog, busy, auditioning, onPreview, save }: {
  member: BookCastMember
  catalog: StudioRolesView
  busy: boolean
  auditioning: boolean
  onPreview: (roleId: string) => void
  save: (roleId: string | undefined, aliases: string[]) => void
}): ReactNode {
  const t = useCopy()
  const [roleId, selectRole] = useState(member.adHocVoiceDesignPrompt ? '' : member.roleId)
  const [aliases, setAliases] = useState(member.aliases?.join(', ') ?? '')
  const name = speakerName(t, member.speakerKey, member.displayName)
  const usable = catalog.roles.find(role => role.id === roleId && role.ready)
  const designReady = !!member.adHocVoiceDesignPrompt && roleId === '' && catalog.hasVoiceDesign
  const groups = new Map<string, StudioRolesView['roles']>()
  for (const role of catalog.roles) {
    const provider = role.provider.startsWith('external:') ? 'external' : role.provider
    const roles = groups.get(provider) ?? []
    roles.push(role)
    groups.set(provider, roles)
  }
  const savedRole = member.adHocVoiceDesignPrompt ? '' : member.roleId
  const dirty = (usable !== undefined && roleId !== savedRole) || aliases !== (member.aliases?.join(', ') ?? '')
  const unavailable = savedRole !== '' && !catalog.roles.some(role => role.id === savedRole && role.ready)
  const aliasId = useId()
  return <li className="novel-drama-cast-row">
    <div className="novel-drama-cast-name">
      <SpeakerMark speakerKey={member.speakerKey} name={member.displayName} color={member.color} />
      {member.locked ? <small>{t('tts.drama.locked')}</small> : null}
      {member.gender ? <small>{t(`tts.drama.${member.gender}`)}</small> : null}
      {member.age ? <small>{t(`tts.drama.${member.age}`)}</small> : null}
      {member.styleHint ? <small>{member.styleHint}</small> : null}
    </div>
    <div className="novel-drama-cast-field">
      <select className="novel-tts-select" aria-label={t('tts.drama.voiceFor', { name })} value={roleId}
        onChange={event => { selectRole(event.currentTarget.value) }}>
        {(!savedRole || member.adHocVoiceDesignPrompt) ? <option value="" disabled>
          {t(member.adHocVoiceDesignPrompt ? 'tts.drama.designed' : 'tts.drama.automatic')}
        </option> : null}
        {unavailable && !catalog.roles.some(role => role.id === savedRole)
          ? <option value={savedRole} disabled>{t('tts.drama.reasonProvider')}</option> : null}
        {[...groups].map(([provider, roles]) => <optgroup key={provider}
          label={t(PROVIDERS.get(provider) ?? 'tts.drama.providerExternal')}>
          {roles.map(role => <option key={role.id} value={role.id} disabled={!role.ready}>
            {role.ready ? role.name : role.name + ' · ' + roleReason(role.unavailableReason, t)}
          </option>)}
        </optgroup>)}
      </select>
      <button type="button" className="novel-btn sm" disabled={usable === undefined && !designReady && !auditioning}
        onClick={() => { onPreview(roleId) }}>
        {t(auditioning ? 'tts.drama.previewStop' : 'tts.drama.preview')}
      </button>
    </div>
    {unavailable ? <small className="novel-drama-notice">{t('tts.drama.unavailableVoice')}</small> : null}
    <div className="novel-drama-cast-field">
      {member.roleId !== '' ? <label className="novel-drama-alias" htmlFor={aliasId}>
        <span>{t('tts.drama.aliases')}</span>
        <input id={aliasId} value={aliases} placeholder={t('tts.drama.aliasPlaceholder')}
          onChange={event => { setAliases(event.currentTarget.value) }} />
      </label> : <span />}
      <button type="button" className="novel-btn sm" disabled={busy || !dirty}
        onClick={() => { save(roleId !== savedRole && usable !== undefined ? roleId : undefined, aliases.split(/[,，]/u).map(alias => alias.trim()).filter(Boolean)) }}>
        {t('tts.drama.save')}
      </button>
    </div>
  </li>
}

export function DramaCastDialog({ bookKey, onClose, opener, children }: {
  bookKey: string; onClose: () => void; opener: HTMLElement | null; children: ReactNode
}): ReactNode {
  const t = useCopy()
  const { dramaCast } = useStore(ttsPlayer)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const audition = useRef<Audition | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const [saving, setSaving] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const [data, setData] = useState<{ cast: BookCastView; catalog: StudioRolesView } | null>(null)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog !== null) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.open = true
    }
    return () => {
      if (typeof dialog?.close === 'function') dialog.close()
      releaseAudition(audition.current, true)
      audition.current = null
    }
  }, [])
  useDialogContract({ panelRef, onClose, opener })
  useEffect(() => {
    const controller = new AbortController()
    void Promise.all([
      apiGet<BookCastView>(queries.ttsDramaCast(bookKey), controller.signal),
      apiGet<StudioRolesView>(ROUTES.ttsStudioRoles.path, controller.signal),
    ]).then(([cast, catalog]) => {
      if (!controller.signal.aborted) setData({ cast, catalog })
    }, () => { if (!controller.signal.aborted) setError(true) })
    return () => { controller.abort() }
  }, [bookKey, attempt])

  const preview = async (member: BookCastMember, roleId: string): Promise<void> => {
    const key = member.speakerKey
    const previous = audition.current
    const toggle = playing === key
    audition.current = null
    releaseAudition(previous, toggle)
    if (toggle) { setPlaying(null); return }
    const active: Audition = { bookKey, controller: new AbortController(), audio: null, url: null, resume: previous?.resume === true }
    audition.current = active
    setPlaying(key)
    setError(false)
    const done = (failed = false): void => {
      if (audition.current !== active) return
      audition.current = null
      releaseAudition(active, true)
      setPlaying(null)
      if (failed) setError(true)
    }
    try {
      const text = t('tts.drama.previewSample')
      const sample = roleId !== '' || !member.adHocVoiceDesignPrompt ? { roleId, text } : {
        roleId: member.roleId, text, roleName: member.displayName, adHocVoiceDesignPrompt: member.adHocVoiceDesignPrompt,
      }
      const wav = await apiBinary(ROUTES.ttsStudioPreview, bodies.ttsStudioPreview(sample), active.controller.signal)
      if (active.controller.signal.aborted) return
      const state = ttsPlayer.get()
      if (state.bookKey === bookKey && (state.playing || state.loading)) {
        pauseListening()
        active.resume = true
      }
      active.url = URL.createObjectURL(wav)
      const audio = new Audio(active.url)
      active.audio = audio
      audio.onended = () => { done() }
      audio.onerror = () => { done(true) }
      await audio.play()
    } catch { done(true) }
  }

  const save = async (speakerKey: string, roleId: string | undefined, aliases: string[]): Promise<void> => {
    if (saving !== null) return
    setSaving(speakerKey)
    setError(false)
    try {
      const edit: BookCastEdit = { bookKey, speakerKey, aliases, ...(roleId === undefined ? {} : { roleId }) }
      const cast = await apiSend<BookCastView>(ROUTES.ttsDramaCastPut, bodies.ttsDramaCastPut(edit))
      refreshDramaCast(cast, speakerKey, roleId !== undefined)
      setData(current => current === null ? null : { ...current, cast })
    } catch { setError(true) }
    finally { setSaving(null) }
  }

  const cast = data === null ? null : dramaCast?.bookKey === bookKey && dramaCast.revision > data.cast.revision ? dramaCast : data.cast
  const members = cast?.members ?? []
  const narrator = members.find(member => member.speakerKey === NARRATOR_SPEAKER_KEY)
    ?? { speakerKey: NARRATOR_SPEAKER_KEY, displayName: '', color: '', roleId: '' }

  return <dialog ref={dialogRef} className="novel-modal form novel-drama-dialog" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault() }}>
    <div ref={panelRef} className="novel-drama-cast">
      <div className="novel-tts-panel-head">
        <strong id={titleId}>{t('tts.drama.cast')}</strong>
        <button type="button" className="novel-btn sm" onClick={onClose}>{t('common.close')}</button>
      </div>
      {error ? <div className="novel-drama-notice" role="alert">
        {t('tts.drama.failedAction')}
        {data === null ? <button type="button" className="novel-btn sm" onClick={() => { setError(false); retry(attempt + 1) }}>{t('common.retry')}</button> : null}
      </div> : null}
      {data === null && !error ? <p role="status">{t('tts.drama.castLoading')}</p> : null}
      {data !== null ? <>
        {!members.length ? <p className="novel-drama-notice">{t('tts.drama.castEmpty')}</p> : null}
        <ul className="novel-drama-cast-list">
          {[narrator, ...members.filter(member => member.speakerKey !== NARRATOR_SPEAKER_KEY)].map(member => (
            <CastRow key={JSON.stringify([member.speakerKey, member.roleId, member.aliases])} member={member} catalog={data.catalog}
              busy={saving !== null} auditioning={playing === member.speakerKey}
              onPreview={role => { void preview(member, role) }}
              save={(role, aliases) => { void save(member.speakerKey, role, aliases) }} />
          ))}
        </ul>
      </> : null}
      {children}
    </div>
  </dialog>
}
