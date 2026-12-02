import type {
  BranchCapabilities, BranchHost, BranchStartOutcome, OutputHandlers, PlaybackBranch, ResumeSegment, SegmentJob,
} from './output-contract.js'

export interface DramaClock {
  now(): number
  after(ms: number, fn: () => void): () => void
}

interface DramaticPause {
  remaining: number
  since: number
  cancel: (() => void) | null
  done: () => void
}

/** A cue uses the usual audio slots. Its score adds a pause between two media events. */
export class DramaBranch implements PlaybackBranch {
  readonly capabilities: BranchCapabilities
  private readonly output: PlaybackBranch
  private readonly liveRate: (rate: number) => void
  private readonly clock: DramaClock
  private gap: DramaticPause | null = null
  private rate = 1
  private generation = 0

  constructor(output: PlaybackBranch, liveRate: (rate: number) => void, clock: DramaClock) {
    this.output = output
    this.liveRate = liveRate
    this.clock = clock
    this.capabilities = { ...output.capabilities, prefetch: false }
  }

  ready(): true { return true }

  async start(job: SegmentJob, handlers: OutputHandlers, host: BranchHost): Promise<BranchStartOutcome> {
    this.clearGap()
    const generation = ++this.generation
    return this.output.start(job, this.rhythm(job.pauseAfterMs ?? 0, handlers, generation), {
      ...host,
      receipt: async current => {
        const receipt = await host.receipt(current)
        if (receipt === null || generation !== this.generation) return null
        this.rate = host.voice().rate
        return { ...receipt, playbackRate: this.rate }
      },
    })
  }

  resume(segment: ResumeSegment, handlers: OutputHandlers): boolean {
    this.rate = segment.playbackRate
    const generation = ++this.generation
    if (this.gap !== null) {
      this.gap.done = handlers.done
      this.resumeGap(this.gap)
      handlers.start?.()
      return true
    }
    return this.output.resume(segment, this.rhythm(segment.pauseAfterMs ?? 0, handlers, generation))
  }

  private rhythm(pause: number, handlers: OutputHandlers, generation: number): OutputHandlers {
    return {
      ...handlers,
      done: () => {
        if (generation !== this.generation || this.gap !== null) return
        if (pause <= 0) { handlers.done(); return }
        const gap = { remaining: pause, since: this.clock.now(), cancel: null, done: handlers.done }
        this.gap = gap
        this.resumeGap(gap)
      },
    }
  }

  private resumeGap(gap: DramaticPause): void {
    gap.since = this.clock.now()
    gap.cancel = this.clock.after(Math.round(gap.remaining / this.rate), () => {
      if (this.gap !== gap) return
      this.gap = null
      gap.done()
    })
  }

  private freezeGap(): void {
    const gap = this.gap
    if (gap === null || gap.cancel === null) return
    gap.cancel()
    gap.cancel = null
    gap.remaining = Math.max(0, gap.remaining - (this.clock.now() - gap.since) * this.rate)
  }

  private clearGap(): void { this.gap?.cancel?.(); this.gap = null }

  setPlaybackRate(rate: number): void {
    const pending = this.gap?.cancel != null
    this.freezeGap()
    this.rate = rate
    this.liveRate(rate)
    if (pending && this.gap !== null) this.resumeGap(this.gap)
  }

  yieldForLoad(): void { this.generation += 1; this.clearGap(); this.output.pause() }
  pause(): void { this.generation += 1; this.freezeGap(); this.output.pause() }
  stop(): void { this.generation += 1; this.clearGap(); this.output.stop() }
  release(): void { this.generation += 1; this.clearGap(); this.output.release() }
  setVolume(volume: number): void { this.output.setVolume(volume) }
  invalidate(): void { this.generation += 1; this.clearGap(); this.output.invalidate() }
  preload(key: string): void { this.output.preload(key) }
  dropPreload(): void { this.output.dropPreload() }
  held(): boolean { return false }
}
