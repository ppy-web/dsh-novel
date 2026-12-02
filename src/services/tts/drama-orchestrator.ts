import type {
  BookCastEdit, BookCastView, DramaAdaptationEvent, DramaAdaptRequest, DramaArchiveInfo,
  DramaArchiveReceipt, DramaChapterRequest, DramaCue, StudioRolesView,
} from '../../shared/wire.js'
import { splitParagraphs } from '../../shared/chapter-text.js'
import { InvalidRequestError, TtsSynthesisError } from '../http/errors.js'
import { log } from '../http/log.js'
import { dramaHash, voiceFor } from './book-cast.js'
import type { BookCastRegistry } from './book-cast.js'
import type { DramaScriptCache, DramaScriptKey, ScriptParagraph, SemanticCue } from './drama-script-cache.js'
import { requireStudio, studioRoles } from './tts-studio-cordis.js'
import type { ArchivedStudioTask, NormalizedSpeechStudio, SpeechStudioGetter } from './tts-studio-cordis.js'
import { abortReasonOf } from './tts-cancel.js'

type WindowEvent = { type: 'cast'; cast: BookCastView } | { type: 'line'; line: SemanticCue } | { type: 'degraded'; reason: string }
interface WindowFeed {
  end: number
  controller: AbortController
  signal: AbortSignal
  subscribers: number
  events: WindowEvent[]
  changed: PromiseWithResolvers<undefined>
  result?: { error?: unknown }
}

interface ScriptRun {
  bookKey: string
  controller: AbortController
  readers: number
}

interface PreparedChapter {
  request: DramaChapterRequest
  paragraphs: string[]
  chapterTitle: string
  bookTitle: string
  chapterContentHash: string
}

function waitForChange(change: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = (): void => { reject(abortReasonOf(signal)) }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    void change.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function endOfWindow(paragraphs: string[], start: number, first: boolean, cached: Record<string, ScriptParagraph>): number {
  const quota = first ? 500 : 1200
  const maxParagraphs = first ? 8 : 20
  let end = start
  let characters = 0
  while (end < paragraphs.length && end - start < maxParagraphs && cached[end] === undefined) {
    const length = paragraphs[end]?.length ?? 0
    if (end > start && characters + length > quota) break
    characters += length
    end += 1
  }
  return end
}

const sceneError = (code: string) => new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', code)

export class DramaOrchestrator {
  private readonly feeds = new Map<string, WindowFeed>()
  private readonly scriptRuns = new Map<string, ScriptRun>()
  private readonly reading = new Map<string, Set<AbortController>>()
  private readonly lifetime = new AbortController()
  private readonly getStudio: SpeechStudioGetter
  private readonly casts: BookCastRegistry
  private readonly scripts: DramaScriptCache
  private readonly readChapter: (request: DramaChapterRequest) => Promise<{ text: string; name: string; bookTitle?: string }>

  constructor(
    getStudio: SpeechStudioGetter, casts: BookCastRegistry, scripts: DramaScriptCache, readChapter: DramaOrchestrator['readChapter'],
  ) {
    this.getStudio = getStudio
    this.casts = casts
    this.scripts = scripts
    this.readChapter = readChapter
  }

  cast(bookKey: string): Promise<BookCastView> { return this.casts.get(bookKey) }

  async editCast(edit: BookCastEdit): Promise<BookCastView> {
    return this.casts.edit(edit, await studioRoles(this.getStudio))
  }

  private async prepare(request: DramaChapterRequest, signal: AbortSignal): Promise<PreparedChapter> {
    signal.throwIfAborted()
    const { text, name, bookTitle } = await this.readChapter(request)
    signal.throwIfAborted()
    const paragraphs = splitParagraphs(text)
    if (paragraphs.length === 0) throw new InvalidRequestError('本章没有可朗读的正文')
    return { request, paragraphs, chapterTitle: name, bookTitle: bookTitle || name, chapterContentHash: dramaHash(JSON.stringify(paragraphs)) }
  }

  private notify(feed: WindowFeed): void {
    feed.changed.resolve(undefined)
    feed.changed = Promise.withResolvers<undefined>()
  }

  private startFeed(
    key: DramaScriptKey, start: number, end: number, chapter: PreparedChapter, studio: NormalizedSpeechStudio,
    scriptSignal: AbortSignal,
  ): WindowFeed {
    const id = JSON.stringify([key, start])
    const current = this.feeds.get(id)
    if (current !== undefined && !current.signal.aborted) return current
    const controller = new AbortController()
    const feed: WindowFeed = {
      end, controller, signal: AbortSignal.any([controller.signal, scriptSignal]),
      subscribers: 0, events: [], changed: Promise.withResolvers<undefined>(),
    }
    this.feeds.set(id, feed)
    const publish = (event: WindowEvent): void => { feed.events.push(event); this.notify(feed) }
    const finished = (result: NonNullable<WindowFeed['result']>): void => {
      feed.result = result
      this.notify(feed)
      if (this.feeds.get(id) === feed) this.feeds.delete(id)
    }
    void this.produce(key, start, end, chapter, studio, feed.signal, publish).then(
      () => finished({}), (error: unknown) => finished({ error }),
    )
    return feed
  }

  private async produce(
    key: DramaScriptKey, start: number, end: number, chapter: PreparedChapter, studio: NormalizedSpeechStudio,
    signal: AbortSignal, publish: (event: WindowEvent) => void,
  ): Promise<void> {
    const { paragraphs } = chapter
    const saved = await this.scripts.get(key)
    const initial = await this.casts.get(key.bookKey)
    signal.throwIfAborted()
    let cast = initial
    publish({ type: 'cast', cast })
    let position = start
    while (position < end) {
      signal.throwIfAborted()
      const stored = saved.paragraphs[position]
      if (stored !== undefined) {
        if (stored.degraded) publish({ type: 'degraded', reason: stored.degraded })
        for (const line of stored.cues) publish({ type: 'line', line })
        position += 1
        continue
      }
      let uncoveredEnd = position + 1
      while (uncoveredEnd < end && saved.paragraphs[uncoveredEnd] === undefined) uncoveredEnd += 1
      const rows: Record<string, ScriptParagraph> = {}
      for (let at = position; at < uncoveredEnd; at += 1) rows[at] = { cues: [] }
      let degraded: string | undefined
      let done = false
      for await (const event of studio.adapt({
        paragraphs, bookTitle: chapter.bookTitle, chapterTitle: chapter.chapterTitle,
        startParagraph: position, endParagraph: uncoveredEnd,
        precedingContext: paragraphs.slice(Math.max(0, position - 2), position),
        existingCast: cast.members,
        ...(cast.narratorRoleId === null ? {} : { narratorRoleId: cast.narratorRoleId }),
        strategy: key.strategy, signal,
      })) {
        signal.throwIfAborted()
        if (event.type === 'cast') {
          cast = await this.casts.merge(key.bookKey, event.cast, signal)
          publish({ type: 'cast', cast })
        } else if (event.type === 'cue') {
          const { paragraphIndex, speakerKey, text, speechInstruction, pauseAfterMs, fallback } = event.cue
          const group = rows[paragraphIndex]
          if (group === undefined) throw new Error('Studio returned a cue outside its chapter window')
          const line: SemanticCue = {
            paragraphIndex, speakerKey, text, pauseAfterMs,
            ...(speechInstruction === undefined ? {} : { speechInstruction }),
            ...(fallback === undefined ? {} : { fallback }),
          }
          group.cues.push(line)
          publish({ type: 'line', line })
        } else if (event.type === 'degraded') {
          degraded = event.reason
          publish(event)
        } else done = true
      }
      if (!done || Object.values(rows).some(row => row.cues.length === 0)) throw new Error('Studio did not cover the chapter window')
      if (degraded !== undefined) for (const row of Object.values(rows)) row.degraded = degraded
      try { await this.scripts.put(key, rows, paragraphs.length, signal) }
      catch (error) {
        signal.throwIfAborted()
        log.warn('章节剧本缓存写入失败', error)
      }
      position = uncoveredEnd
    }
  }

  private async *subscribe(feed: WindowFeed, signal: AbortSignal): AsyncIterable<WindowEvent> {
    feed.subscribers += 1
    try {
      let cursor = 0
      for (;;) {
        signal.throwIfAborted()
        const event = feed.events[cursor]
        if (event !== undefined) {
          cursor += 1
          yield event
        } else if (feed.result !== undefined) {
          if ('error' in feed.result) throw feed.result.error
          return
        } else await waitForChange(feed.changed.promise, signal)
      }
    } finally {
      feed.subscribers -= 1
      if (feed.subscribers === 0 && feed.result === undefined) feed.controller.abort()
    }
  }

  private async scriptSelection(chapter: PreparedChapter, studio: NormalizedSpeechStudio, signal: AbortSignal): Promise<{
    key: DramaScriptKey; catalog: StudioRolesView
  }> {
    const { request, chapterContentHash } = chapter
    const catalog = await studio.roles()
    signal.throwIfAborted()
    if (catalog.health.state !== 'ready') throw sceneError(catalog.health.reason ?? 'studio-no-ready-roles')
    const strategy = request.strategy === 'auto' && !catalog.health.hasLlm ? 'heuristic' : request.strategy
    const { bookKey, sourceId, chapterIndex } = request
    return { key: { bookKey, sourceId, chapterIndex, chapterContentHash, strategy }, catalog }
  }

  private async *live(
    chapter: PreparedChapter, from: number, studio: NormalizedSpeechStudio, caller: AbortSignal,
  ): AsyncIterable<DramaAdaptationEvent> {
    const selection = await this.scriptSelection(chapter, studio, caller)
    caller.throwIfAborted()
    const id = JSON.stringify(selection.key)
    const run = this.scriptRuns.get(id) ?? { bookKey: selection.key.bookKey, controller: new AbortController(), readers: 0 }
    this.scriptRuns.set(id, run)
    run.readers += 1
    const scriptSignal = run.controller.signal
    const signal = AbortSignal.any([caller, scriptSignal])
    try {
      yield* this.streamScript(chapter, from, studio, selection, signal, scriptSignal)
    } finally {
      run.readers -= 1
      if (run.readers === 0 && this.scriptRuns.get(id) === run) this.scriptRuns.delete(id)
    }
  }

  private async *streamScript(
    chapter: PreparedChapter, from: number, studio: NormalizedSpeechStudio,
    { key, catalog }: { key: DramaScriptKey; catalog: StudioRolesView }, signal: AbortSignal, scriptSignal: AbortSignal,
  ): AsyncIterable<DramaAdaptationEvent> {
    const { request, paragraphs } = chapter
    const cached = await this.scripts.get(key)
    let cast = await this.casts.get(key.bookKey)
    signal.throwIfAborted()
    let index = 0
    let first = true
    let lastDegraded: string | undefined
    yield { type: 'cast', cast }
    if (key.strategy !== request.strategy) {
      lastDegraded = 'llm-unavailable'
      yield { type: 'degraded', reason: lastDegraded }
    }
    const cueFor = (line: SemanticCue): DramaAdaptationEvent => {
      const member = cast.members.find(member => member.speakerKey === line.speakerKey)
      if (member === undefined) throw new Error('Chapter cue has no book cast member')
      return { type: 'cue', cue: { index: index++, ...line, ...voiceFor(member, cast, catalog) } }
    }
    let position = Math.min(from, paragraphs.length - 1)
    while (position < paragraphs.length) {
      signal.throwIfAborted()
      const row = cached.paragraphs[position]
      if (row !== undefined) {
        if (row.degraded && row.degraded !== lastDegraded) {
          lastDegraded = row.degraded
          yield { type: 'degraded', reason: row.degraded }
        }
        for (const line of row.cues) yield cueFor(line)
        position += 1
        continue
      }
      const end = endOfWindow(paragraphs, position, first, cached.paragraphs)
      const feed = this.startFeed(key, position, end, chapter, studio, scriptSignal)
      for await (const event of this.subscribe(feed, signal)) {
        if (event.type === 'line') yield cueFor(event.line)
        else if (event.type === 'cast' && event.cast.revision > cast.revision) {
          cast = event.cast
          yield event
        } else if (event.type === 'degraded' && event.reason !== lastDegraded) {
          lastDegraded = event.reason
          yield event
        }
      }
      position = feed.end
      first = false
    }
    signal.throwIfAborted()
    yield { type: 'done', totalCues: index }
  }

  private async completed(chapter: PreparedChapter, studio: NormalizedSpeechStudio): Promise<ArchivedStudioTask | undefined> {
    const { bookKey, chapterIndex } = chapter.request
    const archived = await studio.completed({ bookKey, chapterIndex, chapterContentHash: chapter.chapterContentHash })
    if (archived === undefined || !archived.lines.length) return
    const covered = new Set(archived.lines.map(line => line.sourceParagraphIndex))
    if (covered.size !== chapter.paragraphs.length || chapter.paragraphs.some((_, index) => !covered.has(index))) return
    if (archived.lines.some((line, index) => index > 0 && (line.sourceParagraphIndex ?? -1) < (archived.lines[index - 1]?.sourceParagraphIndex ?? -1))) return
    return archived
  }

  async archiveInfo(request: Omit<DramaChapterRequest, 'strategy'>, signal: AbortSignal): Promise<DramaArchiveInfo | null> {
    const studio = this.getStudio().studio
    if (studio === undefined) return null
    const chapter = await this.prepare({ ...request, strategy: 'heuristic' }, signal)
    const task = await this.completed(chapter, studio)
    return task === undefined ? null : { taskId: task.id, title: task.title }
  }

  async *adapt(request: DramaAdaptRequest, caller: AbortSignal): AsyncIterable<DramaAdaptationEvent> {
    const controller = new AbortController()
    const signal = AbortSignal.any([caller, controller.signal, this.lifetime.signal])
    const liveReaders = this.reading.get(request.bookKey) ?? new Set<AbortController>()
    liveReaders.add(controller)
    this.reading.set(request.bookKey, liveReaders)
    try {
      const studio = requireStudio(this.getStudio)
      const chapter = await this.prepare(request, signal)
      if (!request.archive) {
        yield* this.live(chapter, request.fromParagraph, studio, signal)
        return
      }
      const archived = await this.completed(chapter, studio)
      signal.throwIfAborted()
      if (archived === undefined) throw sceneError('studio-archive-unavailable')
      let index = 0
      for (const [lineIndex, line] of archived.lines.entries()) {
        signal.throwIfAborted()
        const paragraphIndex = line.sourceParagraphIndex
        if (paragraphIndex === undefined || paragraphIndex < request.fromParagraph) continue
        yield { type: 'cue', cue: {
          index: index++, paragraphIndex, roleId: line.roleId, roleName: line.sourceSpeaker?.name ?? line.roleName,
          roleColor: line.sourceSpeaker?.color ?? line.roleColor, speakerKey: line.sourceSpeaker?.key ?? line.roleId,
          text: line.text, pauseAfterMs: line.pauseAfterMs, archive: { taskId: archived.id, lineIndex },
        } }
      }
      yield { type: 'done', totalCues: index }
    } finally {
      liveReaders.delete(controller)
      if (liveReaders.size === 0 && this.reading.get(request.bookKey) === liveReaders) this.reading.delete(request.bookKey)
    }
  }

  async archive(request: DramaChapterRequest, caller: AbortSignal): Promise<DramaArchiveReceipt> {
    const studio = requireStudio(this.getStudio)
    const signal = AbortSignal.any([caller, this.lifetime.signal])
    const chapter = await this.prepare(request, signal)
    const cues: DramaCue[] = []
    for await (const event of this.live(chapter, 0, studio, signal)) {
      if (event.type === 'cue') cues.push(event.cue)
    }
    signal.throwIfAborted()
    return studio.archive({
      kind: 'novel', bookKey: request.bookKey, chapterIndex: request.chapterIndex,
      bookTitle: chapter.bookTitle, chapterTitle: chapter.chapterTitle, chapterContentHash: chapter.chapterContentHash,
    }, cues)
  }

  async recast(request: DramaChapterRequest, caller: AbortSignal): Promise<void> {
    const studio = requireStudio(this.getStudio)
    const signal = AbortSignal.any([caller, this.lifetime.signal])
    const chapter = await this.prepare(request, signal)
    const { key } = await this.scriptSelection(chapter, studio, signal)
    signal.throwIfAborted()
    const id = JSON.stringify(key)
    this.scriptRuns.get(id)?.controller.abort()
    this.scriptRuns.delete(id)
    await this.scripts.clear(key)
  }

  async forget(bookKey: string): Promise<void> {
    for (const controller of this.reading.get(bookKey) ?? []) controller.abort()
    for (const [id, run] of this.scriptRuns) {
      if (run.bookKey !== bookKey) continue
      run.controller.abort()
      this.scriptRuns.delete(id)
    }
    await Promise.all([this.casts.forget(bookKey), this.scripts.forget(bookKey)])
  }

  flush(): Promise<void> { return this.casts.flush() }
  dispose(): void { this.lifetime.abort(); for (const feed of this.feeds.values()) feed.controller.abort() }
}
