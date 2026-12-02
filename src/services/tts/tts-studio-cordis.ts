import type { SpeechAudio, SpeechProviderId } from 'dsh-xiaomi-tts/host-api'
import type {
  BookCastMember, DramaAdaptationEvent, DramaArchiveReceipt, DramaChapterRequest, DramaCue, HostStudioReadout,
  StudioRolesView, StudioVoiceAge, StudioVoiceGender,
} from '../../shared/wire.js'
import { TtsSynthesisError } from '../http/errors.js'
import { guardSynthesis } from './tts-cordis.js'

export type ChapterWindowEvent = Extract<DramaAdaptationEvent, { type: 'cue' | 'degraded' }>
  | { type: 'cast'; cast: BookCastMember[] }
  | { type: 'done'; totalCues: number; strategyUsed: 'llm' | 'heuristic' }

export interface ChapterWindowInput {
  bookTitle?: string
  chapterTitle?: string
  paragraphs: readonly string[]
  startParagraph: number
  endParagraph: number
  precedingContext: readonly string[]
  existingCast: readonly BookCastMember[]
  narratorRoleId?: string
  strategy: DramaChapterRequest['strategy']
  llmRoute?: { provider: string; model: string }
  signal: AbortSignal
}

export interface StudioLineRequest {
  roleId: string
  roleName: string
  text: string
  adHocVoiceDesignPrompt?: string
  speechInstruction?: string
}

interface NovelOrigin {
  kind: 'novel'
  bookKey: string
  bookTitle: string
  chapterIndex: number
  chapterTitle: string
  chapterContentHash: string
}

export interface ArchivedStudioTask {
  id: string
  title: string
  origin?: { kind: string; bookKey?: string; chapterIndex?: number }
  lines: {
    sourceParagraphIndex?: number
    sourceSpeaker?: { key: string; name: string; color: string }
    roleId: string
    roleName: string
    roleColor: string
    text: string
    pauseAfterMs: number
  }[]
}

// The installed development release supplies the audio/provider types. Keep the
// unreleased Studio extension structural so a clean checkout builds with that release.
interface StudioHost {
  readiness(): Promise<{
    ready: boolean
    readyRoleCount: number
    unavailableReason?: string
    hasLlmAdapter: boolean
    hasVoiceDesign: boolean
    directorModeEnabled: boolean
    roles: {
      role: { id: string; name: string; color: string; provider: SpeechProviderId | 'moss'; model: string; voice: string }
      ready: boolean
      unavailableReason?: string
      profile: { gender: StudioVoiceGender; age: StudioVoiceAge; isNarrator: boolean }
    }[]
  }>
  roleLineFingerprint(request: HostLineRequest): Promise<string>
  synthesizeRoleLine(request: HostLineRequest): Promise<{
    data: SpeechAudio['data']; contentType: string; voiceFingerprint: string; roleVoiceRateApplied: boolean
  }>
  streamChapterAdaptation(input: ChapterWindowInput): AsyncIterable<ChapterWindowEvent>
  saveAndStartArchive(input: {
    title: string
    origin: NovelOrigin
    lines: {
      roleId: string
      text: string
      speechInstruction?: string
      pauseAfterMs: number
      sourceParagraphIndex: number
      sourceSpeaker: { key: string; name: string; color: string }
      adHocVoiceDesign?: { name: string; color: string; voiceDesignPrompt: string }
    }[]
  }): Promise<{ script: { id: string; title: string }; task: { id: string; totalLines: number } }>
  findCompletedTaskByOrigin(bookKey: string, chapterIndex: number, chapterContentHash: string): Promise<ArchivedStudioTask | undefined>
  getTaskAudioFile(taskId: string): Promise<{ task: ArchivedStudioTask }>
  getTaskLineAudio(taskId: string, lineIndex: number): Promise<Buffer>
}

interface HostLineRequest {
  roleId?: string
  adHocVoiceDesign?: { name: string; voiceDesignPrompt: string }
  text: string
  speechInstruction?: string
  signal: AbortSignal
}

const REQUIRED_METHODS = [
  'readiness', 'roleLineFingerprint', 'synthesizeRoleLine', 'streamChapterAdaptation', 'saveAndStartArchive',
  'findCompletedTaskByOrigin', 'getTaskAudioFile', 'getTaskLineAudio',
] as const satisfies readonly (keyof StudioHost)[]

export interface NormalizedSpeechStudio {
  roles(): Promise<StudioRolesView>
  fingerprint(request: StudioLineRequest, signal?: AbortSignal): Promise<string>
  synthesize(request: StudioLineRequest, signal?: AbortSignal): ReturnType<StudioHost['synthesizeRoleLine']>
  adapt(input: ChapterWindowInput): AsyncIterable<ChapterWindowEvent>
  archive(origin: NovelOrigin, cues: readonly DramaCue[]): Promise<DramaArchiveReceipt>
  completed(origin: Pick<NovelOrigin, 'bookKey' | 'chapterIndex' | 'chapterContentHash'>): Promise<ArchivedStudioTask | undefined>
  archiveAudio(bookKey: string, chapterIndex: number, taskId: string, lineIndex: number, signal?: AbortSignal): Promise<Buffer>
}

export type StudioConnection = { health: HostStudioReadout; studio?: NormalizedSpeechStudio }
export type SpeechStudioGetter = () => StudioConnection

const healthOnly = (health: HostStudioReadout): StudioRolesView => ({ health, roles: [], hasVoiceDesign: false })
export const absentStudio: SpeechStudioGetter = () => ({ health: { state: 'absent' } })

function isStudioHost(value: unknown): value is StudioHost {
  if (typeof value !== 'object' || value === null) return false
  return REQUIRED_METHODS.every(name => typeof (value as Record<string, unknown>)[name] === 'function')
}

function hostLine(request: StudioLineRequest, signal: AbortSignal): HostLineRequest {
  return {
    ...(request.adHocVoiceDesignPrompt
      ? { adHocVoiceDesign: { name: request.roleName, voiceDesignPrompt: request.adHocVoiceDesignPrompt } }
      : { roleId: request.roleId }),
    text: request.text, signal,
    ...(request.speechInstruction === undefined ? {} : { speechInstruction: request.speechInstruction }),
  }
}

export function studioRoles(get: SpeechStudioGetter): Promise<StudioRolesView> {
  const connection = get()
  return connection.studio?.roles() ?? Promise.resolve(healthOnly(connection.health))
}

export function requireStudio(get: SpeechStudioGetter): NormalizedSpeechStudio {
  const connection = get()
  if (connection.studio !== undefined) return connection.studio
  throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', connection.health.reason ?? 'studio-absent')
}

export function normalizeSpeechStudio(service: unknown): StudioConnection {
  if (service == null) return absentStudio()
  const old: HostStudioReadout = { state: 'not-ready', reason: 'studio-version-too-old' }
  if (!isStudioHost(service)) return { health: old }
  const unreadable: HostStudioReadout = { state: 'not-ready', reason: 'studio-unreadable' }
  return { health: unreadable, studio: {
    async roles() {
      try {
        const snapshot = await guardSynthesis(undefined, () => service.readiness())
        const health: HostStudioReadout = {
          state: snapshot.ready ? 'ready' : 'not-ready',
          readyRoleCount: snapshot.readyRoleCount, hasLlm: snapshot.hasLlmAdapter,
          directorModeEnabled: snapshot.directorModeEnabled,
          ...(snapshot.unavailableReason === undefined ? {} : { reason: snapshot.unavailableReason }),
        }
        return {
          health, hasVoiceDesign: snapshot.hasVoiceDesign,
          roles: snapshot.roles.map(({ role, ready, unavailableReason, profile }) => ({
            id: role.id, name: role.name, color: role.color, provider: role.provider, model: role.model, voice: role.voice,
            ready, ...(unavailableReason === undefined ? {} : { unavailableReason }),
            gender: profile.gender, age: profile.age, isNarrator: profile.isNarrator,
          })),
        }
      } catch { return healthOnly(unreadable) }
    },
    fingerprint: (request, signal) => guardSynthesis(signal, combined => service.roleLineFingerprint(hostLine(request, combined))),
    synthesize: (request, signal) => guardSynthesis(signal, combined => service.synthesizeRoleLine(hostLine(request, combined))),
    adapt: input => service.streamChapterAdaptation(input),
    async archive(origin, cues) {
      const { script, task } = await service.saveAndStartArchive({
        title: origin.chapterTitle || origin.bookTitle, origin,
        lines: cues.map(cue => ({
          roleId: cue.roleId, text: cue.text, pauseAfterMs: cue.pauseAfterMs, sourceParagraphIndex: cue.paragraphIndex,
          sourceSpeaker: { key: cue.speakerKey, name: cue.roleName, color: cue.roleColor },
          ...(cue.speechInstruction === undefined ? {} : { speechInstruction: cue.speechInstruction }),
          ...(cue.adHocVoiceDesignPrompt === undefined ? {} : {
            adHocVoiceDesign: { name: cue.roleName, color: cue.roleColor, voiceDesignPrompt: cue.adHocVoiceDesignPrompt },
          }),
        })),
      })
      return { scriptId: script.id, taskId: task.id, title: script.title, lineCount: task.totalLines }
    },
    completed: origin => service.findCompletedTaskByOrigin(origin.bookKey, origin.chapterIndex, origin.chapterContentHash),
    archiveAudio: (bookKey, chapterIndex, taskId, lineIndex, signal) => guardSynthesis(signal, async combined => {
      const { task } = await service.getTaskAudioFile(taskId)
      const origin = task.origin
      if (origin?.kind !== 'novel' || origin.bookKey !== bookKey || origin.chapterIndex !== chapterIndex) {
        throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', 'studio-archive-unavailable')
      }
      combined.throwIfAborted()
      return service.getTaskLineAudio(taskId, lineIndex)
    }),
  } }
}
