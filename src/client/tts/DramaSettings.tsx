import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ROUTES, bodies, isDramaStrategy, queries } from '../../shared/wire.js'
import type { DramaArchiveInfo, DramaArchiveReceipt, HostStudioReadout, ListenMode } from '../../shared/wire.js'
import { apiGet, apiSend } from '../app/api.js'
import { useCopy } from '../copy/index.js'
import { pushError } from '../app/transient.js'
import type { TtsPlayerState } from './player.js'
import { recastDramaChapter, setDramaStrategy, setListenMode } from './player.js'
import { ttsErrorMessage } from './tts-error.js'
import { DramaCastDialog } from './DramaCastDialog.js'

function studioHint(studio: HostStudioReadout): 'tts.drama.absent' | 'tts.drama.upgrade' | 'tts.drama.notReady' {
  if (studio.state === 'absent') return 'tts.drama.absent'
  return studio.reason === 'studio-version-too-old' ? 'tts.drama.upgrade' : 'tts.drama.notReady'
}

export function DramaSettings({ studio, state }: { studio: HostStudioReadout; state: TtsPlayerState }): ReactNode {
  const t = useCopy()
  const [castOpen, openCast] = useState(false)
  const castButton = useRef<HTMLButtonElement>(null)
  const [archive, setArchive] = useState<{ chapter: string; info: DramaArchiveInfo | null } | null>(null)
  const [queue, setQueue] = useState<{ chapter: string; status: 'pending' | 'failed' } | {
    chapter: string; status: 'queued'; receipt: DramaArchiveReceipt
  } | null>(null)
  const [recasting, setRecasting] = useState(false)
  const { bookKey, sourceId, chapterIndex, listenMode, dramaStrategy } = state
  const chapter = JSON.stringify([bookKey, sourceId, chapterIndex])
  const drama = listenMode === 'drama'
  const ready = studio.state === 'ready'
  const compatible = studio.state !== 'absent' && studio.reason !== 'studio-version-too-old'
  const recording = queue?.chapter === chapter ? queue : null
  const info = archive?.chapter === chapter ? archive.info : null
  const poll = recording?.status === 'queued' && info === null

  useEffect(() => {
    if (!compatible || bookKey === null || sourceId === null || !drama && ready) return
    const controller = new AbortController()
    const path = queries.ttsDramaArchiveStatus({ bookKey, sourceId, chapterIndex })
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = (): void => {
      void apiGet<DramaArchiveInfo | null>(path, controller.signal).then(found => {
        if (controller.signal.aborted) return
        setArchive({ chapter, info: found })
        if (found === null && poll) timer = setTimeout(read, 3000)
      }, () => undefined)
    }
    read()
    return () => { controller.abort(); if (timer !== undefined) clearTimeout(timer) }
  }, [bookKey, chapter, chapterIndex, compatible, drama, poll, ready, sourceId])

  const choose = (mode: ListenMode, recorded = false): void => {
    void setListenMode(mode, recorded).catch((error: unknown) => { pushError(ttsErrorMessage(t, error)) })
  }
  const archiveChapter = async (): Promise<void> => {
    if (bookKey === null || sourceId === null || recording?.status === 'pending') return
    setQueue({ chapter, status: 'pending' })
    try {
      const receipt = await apiSend<DramaArchiveReceipt>(ROUTES.ttsDramaArchive, bodies.ttsDramaArchive({ bookKey, sourceId, chapterIndex, strategy: dramaStrategy }))
      setQueue(current => current?.chapter === chapter ? { chapter, status: 'queued', receipt } : current)
    } catch { setQueue(current => current?.chapter === chapter ? { chapter, status: 'failed' } : current) }
  }
  const recast = async (): Promise<void> => {
    if (bookKey === null || sourceId === null) return
    setRecasting(true)
    try { await recastDramaChapter({ bookKey, sourceId, chapterIndex, strategy: dramaStrategy }) }
    catch (error) { pushError(ttsErrorMessage(t, error)) }
    finally { setRecasting(false) }
  }
  const busy = recasting || recording?.status === 'pending'
  const canRecord = ready && !busy && state.paragraphCount > 0
  const archiveButton = <button type="button" className="novel-chip" disabled={!canRecord}
    onClick={() => { void archiveChapter() }}>{t('tts.drama.archive')}</button>
  const recordingNotice = recording === null ? null : <small role="status" className="novel-drama-notice">
    {recording.status === 'queued'
      ? t('tts.drama.archived', { title: recording.receipt.title, count: recording.receipt.lineCount })
      : t(recording.status === 'pending' ? 'tts.drama.archiving' : 'tts.drama.failedAction')}
  </small>
  return <div className="novel-tts-group novel-drama-settings">
    <div className="novel-drama-mode" role="group" aria-label={t('tts.drama.mode')}>
      <button type="button" className={drama ? 'novel-chip' : 'novel-chip on'} aria-pressed={!drama} onClick={() => { choose('single') }}>
        {t('tts.drama.single')}
      </button>
      <button type="button" className={drama ? 'novel-chip on' : 'novel-chip'} disabled={!ready} aria-pressed={drama}
        onClick={() => { choose('drama') }}>{t('tts.drama.drama')}</button>
    </div>
    {!ready ? <small className="novel-drama-notice">{t(studioHint(studio))}</small> : null}
    {drama ? <>
      <label className="novel-tts-row">
        <span className="novel-tts-label">{t('tts.drama.strategy')}</span>
        <select className="novel-tts-select" value={dramaStrategy} onChange={event => {
          const { value } = event.currentTarget
          if (isDramaStrategy(value)) setDramaStrategy(value)
        }}>
          <option value="auto">{t('tts.drama.auto')}</option>
          <option value="heuristic">{t('tts.drama.heuristic')}</option>
        </select>
      </label>
      {dramaStrategy === 'auto' && !studio.hasLlm
        ? <small className="novel-drama-notice">{t('tts.drama.noLlm')}</small>
        : state.dramaStatus === 'degraded' ? <small className="novel-drama-notice">{t('tts.drama.degraded')}</small> : null}
      <div className="novel-tts-actions">
        <button type="button" className="novel-chip" ref={castButton} disabled={!compatible || bookKey === null} onClick={() => { openCast(true) }}>
          {state.dramaCast === null ? t('tts.drama.cast') : t('tts.drama.castCount', { count: state.dramaCast.members.length })}
        </button>
        {castOpen ? null : archiveButton}
      </div>
      {castOpen ? null : recordingNotice}
    </> : null}
    {info !== null && !state.archivePlayback ? <div className="novel-tts-actions">
      <button type="button" className="novel-chip" title={info.title} onClick={() => { choose('drama', true) }}>
        {t('tts.drama.playArchive')}
      </button>
    </div> : null}
    {state.archivePlayback && ready ? <div className="novel-tts-actions">
      <button type="button" className="novel-chip" onClick={() => { choose('drama') }}>{t('tts.drama.playLive')}</button>
    </div> : null}
    {castOpen && bookKey !== null ? <DramaCastDialog key={bookKey} bookKey={bookKey} opener={castButton.current} onClose={() => { openCast(false) }}>
      <div className="novel-tts-group">
        <div className="novel-tts-actions">
          {archiveButton}
          <button type="button" className="novel-chip" disabled={!canRecord} onClick={() => { void recast() }}>
            {t(recasting ? 'tts.drama.recasting' : 'tts.drama.recast')}
          </button>
        </div>
        {recordingNotice}
      </div>
    </DramaCastDialog> : null}
  </div>
}
