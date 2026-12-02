import type { BookCastMember, DramaAdaptRequest, DramaCue, DramaSynthesizeRequest, SynthesisReceipt } from '../../shared/wire.js'
import { DramaChannel } from './drama-channel.js'
import type { DramaTransport } from './drama-channel.js'

export interface DramaPlaybackPlatform {
  stream: DramaTransport
  synthesize(request: DramaSynthesizeRequest, signal: AbortSignal): Promise<SynthesisReceipt>
}

export class DramaTrack {
  readonly channel: DramaChannel
  readonly archive: boolean
  readonly chapterIndex: number
  cursor: number | null = null
  waiting: number | null = null
  readonly retried = new Set<number>()
  private readonly request: DramaAdaptRequest
  private readonly platform: DramaPlaybackPlatform
  private readonly onChange: () => void
  private readonly receipts = new Map<number, SynthesisReceipt>()
  private readonly inFlight = new Map<number, { promise: Promise<SynthesisReceipt>; controller: AbortController }>()
  private readonly attempted = new Set<number>()
  private readonly edits = new Map<string, BookCastMember>()

  constructor(request: DramaAdaptRequest, platform: DramaPlaybackPlatform, onChange: () => void) {
    this.platform = platform
    this.request = request
    this.onChange = onChange
    this.archive = request.archive === true
    this.chapterIndex = request.chapterIndex
    this.channel = new DramaChannel(request, platform.stream, onChange)
  }

  get pending(): number { return this.inFlight.size }
  get started(): boolean { return this.cursor !== null }

  peek(index: number): SynthesisReceipt | undefined { return this.receipts.get(index) }

  effective(cue: DramaCue): DramaCue {
    const edit = this.edits.get(cue.speakerKey)
    if (edit === undefined || cue.archive !== undefined) return cue
    const next = { ...cue, roleId: edit.roleId }
    if (edit.adHocVoiceDesignPrompt === undefined) delete next.adHocVoiceDesignPrompt
    else next.adHocVoiceDesignPrompt = edit.adHocVoiceDesignPrompt
    return next
  }

  receipt(cue: DramaCue): Promise<SynthesisReceipt> {
    const index = cue.index
    const cached = this.receipts.get(index)
    if (cached !== undefined) return Promise.resolve(cached)
    const running = this.inFlight.get(index)
    if (running !== undefined) return running.promise
    const { bookKey, chapterIndex } = this.request
    const controller = new AbortController()
    const { signal } = controller
    const current = this.effective(cue)
    const common = { bookKey, chapterIndex, rate: 1 }
    const input: DramaSynthesizeRequest = current.archive !== undefined
      ? { ...common, cueIndex: current.archive.lineIndex, archiveTaskId: current.archive.taskId }
      : {
          ...common, cueIndex: index, text: current.text, roleId: current.roleId, roleName: current.roleName,
          ...(current.speechInstruction === undefined ? {} : { speechInstruction: current.speechInstruction }),
          ...(current.adHocVoiceDesignPrompt === undefined ? {} : { adHocVoiceDesignPrompt: current.adHocVoiceDesignPrompt }),
        }
    const job = this.platform.synthesize(input, signal).then(receipt => {
      signal.throwIfAborted()
      this.receipts.set(index, receipt)
      return receipt
    }).finally(() => {
      if (this.inFlight.get(index)?.promise === job) {
        this.inFlight.delete(index)
        this.onChange()
      }
    })
    this.inFlight.set(index, { promise: job, controller })
    return job
  }

  prefetch(start: number, end: number, slots: number): void {
    for (let index = start; index < end && slots > 0; index += 1) {
      const cue = this.channel.cues[index]
      if (cue === undefined) break
      if (this.receipts.has(index) || this.inFlight.has(index) || this.attempted.has(index)) continue
      this.attempted.add(index)
      slots -= 1
      void this.receipt(cue).catch(() => undefined)
    }
  }

  retry(index: number): boolean {
    if (this.retried.has(index)) return false
    this.retried.add(index)
    this.receipts.delete(index)
    return true
  }

  cancelSynthesis(): void {
    for (const entry of this.inFlight.values()) entry.controller.abort()
    this.inFlight.clear()
    this.attempted.clear()
  }

  suspend(): void { this.channel.suspend(); this.cancelSynthesis() }

  rebind(member: BookCastMember): boolean {
    if (this.archive) return false
    this.edits.set(member.speakerKey, member)
    for (const cue of this.channel.cues) {
      if (cue.speakerKey === member.speakerKey) {
        this.inFlight.get(cue.index)?.controller.abort()
        this.inFlight.delete(cue.index)
        this.receipts.delete(cue.index)
        this.retried.delete(cue.index)
        this.attempted.delete(cue.index)
      }
    }
    return this.cursor !== null && this.channel.cues[this.cursor]?.speakerKey === member.speakerKey
  }
}
