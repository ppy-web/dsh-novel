import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TTS_DEFAULTS } from '../../../src/shared/wire.js'
import type { DramaAdaptationEvent, DramaAdaptRequest, DramaCue, DramaSynthesizeRequest } from '../../../src/shared/wire.js'
import { debounce } from '../../../src/client/app/util.js'
import { BytesOutput } from '../../../src/client/tts/bytes-output.js'
import { ListenSession } from '../../../src/client/tts/listen-session.js'
import { createListenBranches } from '../../../src/client/tts/playback-branches.js'
import type { DramaTransport } from '../../../src/client/tts/drama-channel.js'
import { FakeAudio } from './tts-fakes.js'

class AudioSlot extends FakeAudio { playbackRate = 1 }
const flush = async () => { for (let round = 0; round < 35; round += 1) await Promise.resolve() }

function cue(index: number, paragraphIndex: number, key: string, text: string, pauseAfterMs = 0): DramaCue {
  return { index, paragraphIndex, speakerKey: key, roleName: key, roleId: key, roleColor: '#2255ff', text, pauseAfterMs }
}
function push(frames: DramaCue[], emit: (event: DramaAdaptationEvent) => void): void {
  for (const line of frames) emit({ type: 'cue', cue: line })
  emit({ type: 'done', totalCues: frames.length })
}

function setup(units: string[][], transport: DramaTransport) {
  const audio: AudioSlot[] = []
  const after = (ms: number, cb: () => void) => { const timer = setTimeout(cb, ms); return () => { clearTimeout(timer) } }
  const branches = createListenBranches({
    bytes: new BytesOutput({ create: () => { const slot = new AudioSlot(); audio.push(slot); return slot } }),
    direct: { start: vi.fn(), pause: vi.fn(), release: vi.fn(), stop: vi.fn(), setVolume: vi.fn() },
  }, async () => true, { now: Date.now, after })
  const synthesize = vi.fn(async (request: DramaSynthesizeRequest) => ({ key: JSON.stringify(request), playbackRate: 1 }))
  const stream = vi.fn(transport)
  const saveListen = vi.fn(async () => {})
  const session = new ListenSession({
    branches,
    after, now: Date.now, debounce, watchPageHide: () => () => {},
    defaults: () => TTS_DEFAULTS,
    fetchChapters: async () => units.map((_, index) => ({ index, name: `章${index}`, url: `chapter:${index}` })),
    fetchUnits: async (_source, _book, index) => units[index] ?? [],
    shelfEntryOf: async () => null,
    saveListen, saveProgress: async () => {},
    synthesize: async () => ({ key: 'single', playbackRate: 1 }),
    drama: { stream, synthesize },
  })
  const start = () => session.startListening({ sourceId: 'source', bookKey: 'book', title: '书', listenMode: 'drama' })
  const live = () => audio.find(slot => !slot.paused)
  return { session, start, live, stream, synthesize, saveListen }
}

describe('多角色听书会话', () => {
  beforeEach(() => { vi.useFakeTimers(); FakeAudio.reset() })
  afterEach(() => { vi.useRealTimers() })

  it('同段多句保留阅读位置，停顿随倍速变化，暂停停顿后继续并复用音频', async () => {
    const { session, start, live, synthesize, saveListen } = setup([['第一段完整文字', '第二段']], async (_input, emit) => {
      push([cue(0, 0, 'narrator', '第一段', 400), cue(1, 0, 'lin', '完整文字'), cue(2, 1, 'lin', '第二段')], emit)
    })
    try {
      await start()
      await flush()
      expect(session.state.get()).toMatchObject({ paragraphIndex: 0, paragraphText: '第一段完整文字', activeSpeaker: { speakerKey: 'narrator' } })
      const warm = synthesize.mock.calls.length
      session.setListenRate(2)
      const first = live()
      expect(first?.playbackRate).toBe(2)
      first?.fireEnded()
      await vi.advanceTimersByTimeAsync(100)
      session.pauseListening()
      await vi.advanceTimersByTimeAsync(300)
      expect(session.state.get().activeSpeaker?.speakerKey).toBe('narrator')
      session.resumeListening()
      await vi.advanceTimersByTimeAsync(99)
      expect(session.state.get().activeSpeaker?.speakerKey).toBe('narrator')
      await vi.advanceTimersByTimeAsync(1)
      expect(session.state.get()).toMatchObject({ paragraphIndex: 0, activeSpeaker: { speakerKey: 'lin', cueText: '完整文字' } })
      expect(live()?.playbackRate).toBe(2)
      expect(synthesize).toHaveBeenCalledTimes(warm)
      live()?.fireEnded()
      await flush()
      expect(session.state.get().paragraphIndex).toBe(1)
      session.pauseListening()
      expect(saveListen).toHaveBeenLastCalledWith('book', expect.objectContaining({ paragraphIndex: 1, mode: 'drama', rate: 2 }))
    } finally { session.dispose() }
  })

  it('跳到未编排段会取消旧流，修改在播角色直接换声', async () => {
    const calls: { input: DramaAdaptRequest; signal: AbortSignal }[] = []
    const { session, start, synthesize, stream } = setup([['第一段', '第二段', '第三段']], async (input, emit, signal) => {
      calls.push({ input, signal })
      if (input.fromParagraph === 0) {
        emit({ type: 'cue', cue: cue(0, 0, 'lin', '第一段') })
        await new Promise<void>(resolve => signal.addEventListener('abort', () => { resolve() }, { once: true }))
      } else push([cue(0, 2, 'lin', '第三段')], emit)
    })
    try {
      await start()
      session.seekParagraph(2)
      await flush()
      expect(calls[0]?.signal.aborted).toBe(true)
      expect(calls[1]?.input.fromParagraph).toBe(2)
      expect(session.state.get()).toMatchObject({ paragraphIndex: 2, activeSpeaker: { cueText: '第三段' } })
      session.refreshDramaCast({
        bookKey: 'book', narratorRoleId: null, revision: 1, updatedAt: 1,
        members: [{ speakerKey: 'lin', displayName: '林青', roleId: 'moss-1', color: '#2255ff', locked: true }],
      }, 'lin', true)
      await flush()
      expect(synthesize).toHaveBeenLastCalledWith(expect.objectContaining({ text: '第三段', roleId: 'moss-1' }), expect.any(AbortSignal))
      expect(stream).toHaveBeenCalledTimes(2)
    } finally { session.dispose() }
  })

  it('章末预编排与合成的首句交给下一章播放', async () => {
    const { session, start, live, stream, synthesize } = setup([['第一章'], ['第二章']], async (input, emit) => {
      push([cue(0, 0, 'narrator', input.chapterIndex === 0 ? '第一章' : '第二章')], emit)
    })
    try {
      await start()
      await flush()
      expect(stream.mock.calls.map(([input]) => input.chapterIndex)).toEqual([0, 1])
      expect(synthesize.mock.calls.map(([input]) => input.chapterIndex)).toEqual([0, 1])
      live()?.fireEnded()
      await flush()
      expect(session.state.get()).toMatchObject({ chapterIndex: 1, paragraphIndex: 0, activeSpeaker: { cueText: '第二章' }, playing: true })
      expect(stream).toHaveBeenCalledTimes(2)
      expect(synthesize).toHaveBeenCalledTimes(2)
    } finally { session.dispose() }
  })
})
