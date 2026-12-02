import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { LOCAL_SOURCE_ID, NOVEL_API_PREFIX, ROUTES, bodies, paramOps, queries, ttsAudioUrl } from '../../src/shared/wire.js'
import type { BookCastView, DramaAdaptationEvent, DramaArchiveReceipt, DramaChapterRequest, SynthesisReceipt, TtsSourcesView } from '../../src/shared/wire.js'
import { ReadingService } from '../../src/services/reading/reading.js'
import { normalizeSpeechStudio } from '../../src/services/tts/tts-studio-cordis.js'
import type { ArchivedStudioTask, ChapterWindowEvent, ChapterWindowInput } from '../../src/services/tts/tts-studio-cordis.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { errorOf, startServer, valueOf } from './helpers.js'

const wav = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100', 'hex')
const member = { speakerKey: 'lin', displayName: '林青', gender: 'female' as const, roleId: 'one', color: '#4187ff' }
const role = (id: string) => ({
  role: { id, name: id, color: '#4187ff', provider: 'xiaomi', model: 'fixture', voice: id },
  ready: true, profile: { age: 'adult', gender: 'female', isNarrator: false },
})

function fakeStudio(pending: Promise<void> = Promise.resolve()) {
  let archived: ArchivedStudioTask | undefined
  const data = { script: 'script-id', task: 'recording-id' }
  const streamChapterAdaptation = vi.fn(async function*(input: ChapterWindowInput): AsyncGenerator<ChapterWindowEvent> {
    yield { type: 'cast', cast: [member] }
    await pending
    input.signal.throwIfAborted()
    let index = 0
    for (let i = input.startParagraph; i < input.endParagraph; i += 1) {
      yield { type: 'cue', cue: {
        index: index++, paragraphIndex: i, roleId: 'one', roleColor: member.color, speakerKey: 'lin', roleName: '林青',
        text: input.paragraphs[i] ?? '', pauseAfterMs: 120,
      } }
    }
    yield { type: 'done', totalCues: index, strategyUsed: 'heuristic' }
  })
  return {
    readiness: async () => ({ ready: true, readyRoleCount: 2, hasLlmAdapter: false, hasVoiceDesign: false, directorModeEnabled: true, roles: [role('one'), role('two')] }),
    roleLineFingerprint: async (p: { roleId: string }) => p.roleId,
    synthesizeRoleLine: vi.fn(async (p: { roleId: string }) => ({
      data: wav, contentType: 'audio/wav', voiceFingerprint: p.roleId, roleVoiceRateApplied: true,
    })),
    streamChapterAdaptation,
    saveAndStartArchive: vi.fn(async (input: {
      title: string
      origin: NonNullable<ArchivedStudioTask['origin']>
      lines: (Omit<ArchivedStudioTask['lines'][number], 'roleName' | 'roleColor'>)[]
    }) => {
      archived = { ...input, id: data.task, lines: input.lines.map(line => ({ ...line, roleName: line.roleId, roleColor: '#4187ff' })) }
      return { script: { id: data.script, title: input.title }, task: { id: data.task, totalLines: input.lines.length } }
    }),
    findCompletedTaskByOrigin: async () => archived,
    getTaskAudioFile: async () => ({ task: archived }),
    getTaskLineAudio: vi.fn(async () => wav),
  }
}

async function setup(initial?: unknown) {
  let host = initial
  const dir = await makeTempDir('novel-drama-api-')
  const service = trackService(await ReadingService.create({ dir, tts: { speechStudio: () => normalizeSpeechStudio(host) } }))
  const book = await service.localImport(Buffer.from('第一章 夜灯\n\n林青推开门。\n\n屋里还亮着一盏灯。'), '夜灯.txt')
  const { base, close } = await startServer(service)
  const request: DramaChapterRequest = { bookKey: book.bookKey, sourceId: LOCAL_SOURCE_ID, chapterIndex: 0, strategy: 'heuristic' }
  const send = (target: { path: string; method: string }, body?: unknown, signal?: AbortSignal): Promise<Response> =>
    fetch(base + NOVEL_API_PREFIX + '/' + target.path, {
      method: target.method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      ...(signal === undefined ? {} : { signal }),
    })
  const adapt = (signal?: AbortSignal, recorded = false) => send(ROUTES.ttsDramaAdapt, bodies.ttsDramaAdapt({ ...request, fromParagraph: 0, archive: recorded }), signal)
  return { dir, request, service, send, adapt, close, setHost: (value: unknown) => { host = value } }
}

async function cues(response: Response) {
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  const frames = (await response.text()).split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice('data: '.length)) as DramaAdaptationEvent)
  expect(frames.at(-1)?.type).toBe('done')
  return frames.flatMap(event => event.type === 'cue' ? [event.cue] : [])
}

describe('录音棚跨插件路由', () => {
  it('探测缺席与旧版服务，后安装即生效，单人源始终可读', async () => {
    const { send, setHost, adapt, close } = await setup()
    try {
      const sources = async () => valueOf<TtsSourcesView>(await send(ROUTES.ttsSources))
      expect((await sources()).hostStudio).toMatchObject({ state: 'absent' })
      expect((await errorOf(await adapt())).code).toBe('TTS_ENGINE_UNAVAILABLE')
      setHost({ snapshot: () => ({}) })
      expect((await sources()).hostStudio).toMatchObject({ state: 'not-ready', reason: 'studio-version-too-old' })
      expect((await sources()).sources.map(source => source.id)).toContain('browser:local')
      setHost(fakeStudio())
      expect((await sources()).hostStudio).toMatchObject({ state: 'ready', readyRoleCount: 2 })
    } finally { await close() }
  })

  it('合并并发编排，换角复用剧本，倍速复用音频，显式归档后按原段重放', async () => {
    const gate = Promise.withResolvers<undefined>()
    const host = fakeStudio(gate.promise)
    const { dir, request, send, adapt, close } = await setup(host)
    try {
      const streams = Promise.all([adapt().then(cues), adapt().then(cues)])
      await vi.waitFor(() => { expect(host.streamChapterAdaptation).toHaveBeenCalledTimes(1) })
      gate.resolve(undefined)
      const [a, b] = await streams
      expect(a).toEqual(b)
      expect(a.map(cue => cue.paragraphIndex)).toEqual([0, 1])
      expect(host.saveAndStartArchive).not.toHaveBeenCalled()

      const edited = await valueOf<BookCastView>(await send(ROUTES.ttsDramaCastPut, {
        bookKey: request.bookKey, speakerKey: 'lin', roleId: 'two', aliases: ['小林'],
      }))
      expect(edited.members).toMatchObject([{ roleId: 'two', locked: true, aliases: ['小林'] }])
      const remapped = await cues(await adapt())
      expect(remapped.map(cue => cue.roleId)).toEqual(['two', 'two'])
      expect(host.streamChapterAdaptation).toHaveBeenCalledTimes(1)

      const live = { ...request, cueIndex: 0, roleId: 'two', roleName: '林青', text: '林青推开门。', rate: 1 }
      const synth = async (rate: number) => valueOf<SynthesisReceipt>(
        await send(ROUTES.ttsDramaSynthesize, bodies.ttsDramaSynthesize({ ...live, rate })),
      )
      const [normal, fast] = await Promise.all([synth(1), synth(2)])
      expect(fast).toEqual({ key: normal.key, playbackRate: 2 })
      expect(host.synthesizeRoleLine).toHaveBeenCalledTimes(1)
      const preview = await send(ROUTES.ttsStudioPreview, { roleId: 'two', text: '试听台词' })
      expect(preview.headers.get('content-type')).toBe('audio/wav')
      expect(Buffer.from(await preview.arrayBuffer())).toEqual(wav)

      const archived = await valueOf<DramaArchiveReceipt>(await send(ROUTES.ttsDramaArchive, bodies.ttsDramaArchive(request)))
      expect(archived.lineCount).toBe(2)
      expect(await valueOf(await send({ method: 'GET', path: queries.ttsDramaArchiveStatus(request) })))
        .toMatchObject({ taskId: archived.taskId })
      const records = await cues(await adapt(undefined, true))
      expect(records.map(cue => cue.paragraphIndex)).toEqual([0, 1])
      const archiveReceipt = await valueOf<SynthesisReceipt>(await send(ROUTES.ttsDramaSynthesize, {
        ...request, cueIndex: 0, archiveTaskId: archived.taskId, rate: 1,
      }))
      expect(host.getTaskLineAudio).toHaveBeenCalledWith(archived.taskId, 0)
      const read = await send({ method: 'GET', path: ttsAudioUrl(archiveReceipt.key).slice(NOVEL_API_PREFIX.length + 1) })
      expect(Buffer.from(await read.arrayBuffer())).toEqual(wav)

      expect(await valueOf(await send(ROUTES.ttsDramaRecast, bodies.ttsDramaRecast(request)))).toBeNull()
      expect((await cues(await adapt())).map(cue => cue.roleId)).toEqual(['two', 'two'])
      expect(host.streamChapterAdaptation).toHaveBeenCalledTimes(2)
      expect(await cues(await adapt(undefined, true))).toEqual(records)

      const deletion = await send(paramOps.shelfDelete.at(request.bookKey))
      expect(deletion.status).toBe(200)
      expect(await readdir(join(dir, 'drama', 'casts'))).toEqual([])
      expect(await readdir(join(dir, 'drama', 'scripts'))).toEqual([])
    } finally { gate.resolve(undefined); await close() }
  })

  it('断开最后一个 SSE 订阅会向录音棚发送取消信号', async () => {
    const gate = Promise.withResolvers<undefined>()
    const host = fakeStudio(gate.promise)
    const { adapt, close } = await setup(host)
    const controller = new AbortController()
    try {
      const response = await adapt(controller.signal)
      expect(response.ok).toBe(true)
      await vi.waitFor(() => { expect(host.streamChapterAdaptation.mock.calls).toHaveLength(1) })
      const caller = host.streamChapterAdaptation.mock.calls[0]?.[0].signal
      expect(caller?.aborted).toBe(false)
      controller.abort()
      await vi.waitFor(() => { expect(caller?.aborted).toBe(true) })
    } finally { controller.abort(); gate.resolve(undefined); await close() }
  })

  it('重编排取消当前策略的旧窗口并使新请求另起窗口', async () => {
    const gate = Promise.withResolvers<undefined>()
    const host = fakeStudio(gate.promise)
    const { adapt, request, send, close } = await setup(host)
    try {
      const original = await adapt()
      const oldEvents = original.text()
      await vi.waitFor(() => { expect(host.streamChapterAdaptation).toHaveBeenCalledTimes(1) })
      expect((await send(ROUTES.ttsDramaRecast, bodies.ttsDramaRecast(request))).ok).toBe(true)
      expect(host.streamChapterAdaptation.mock.calls[0]?.[0].signal.aborted).toBe(true)
      const replacement = adapt().then(cues)
      await vi.waitFor(() => { expect(host.streamChapterAdaptation).toHaveBeenCalledTimes(2) })
      gate.resolve(undefined)
      expect(await oldEvents).not.toContain('"type":"cue"')
      expect((await replacement).map(cue => cue.paragraphIndex)).toEqual([0, 1])
    } finally { gate.resolve(undefined); await close() }
  })
})
