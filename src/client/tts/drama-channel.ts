import type { BookCastView, DramaAdaptationEvent, DramaAdaptRequest, DramaCue } from '../../shared/wire.js'

export type DramaStatus = 'idle' | 'adapting' | 'ready' | 'degraded' | 'error'
export type DramaTransport = (
  request: DramaAdaptRequest, onEvent: (event: DramaAdaptationEvent) => void, signal: AbortSignal,
) => Promise<void>

function nextSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {}
  const promise = new Promise<void>(settle => { resolve = settle })
  return { promise, resolve }
}

/** One chapter stream, with stable local cue indices across a reconnect. */
export class DramaChannel {
  readonly cues: DramaCue[] = []
  readonly paragraphToCueIndex = new Map<number, number>()
  status: DramaStatus = 'idle'
  cast: BookCastView | null = null
  private readonly request: DramaAdaptRequest
  private readonly transport: DramaTransport
  private readonly onChange: () => void
  private changed = nextSignal()
  private controller: AbortController | null = null
  private complete = false
  private degraded = false

  constructor(request: DramaAdaptRequest, transport: DramaTransport, onChange: () => void) {
    this.request = request
    this.transport = transport
    this.onChange = onChange
  }

  private emit(): void {
    this.changed.resolve()
    this.changed = nextSignal()
    this.onChange()
  }

  begin(): void {
    if (this.controller !== null || this.complete) return
    const controller = new AbortController()
    this.controller = controller
    this.status = this.cues.length ? (this.degraded ? 'degraded' : 'ready') : 'adapting'
    this.emit()
    void this.consume(controller.signal).catch(() => {
      if (controller.signal.aborted) return
      this.status = 'error'
      this.emit()
    }).finally(() => {
      if (this.controller === controller) this.controller = null
    })
  }

  suspend(): void {
    this.controller?.abort()
    this.controller = null
  }

  private async consume(signal: AbortSignal): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const fromParagraph = this.cues.at(-1)?.paragraphIndex ?? this.request.fromParagraph
      const replay = this.cues.slice(this.paragraphToCueIndex.get(fromParagraph) ?? this.cues.length)
      let seen = 0
      try {
        await this.transport({ ...this.request, fromParagraph }, event => {
          if (signal.aborted) return
          switch (event.type) {
            case 'cast': this.cast = event.cast; break
            case 'degraded': this.degraded = true; this.status = 'degraded'; break
            case 'cue': {
              const { cue } = event
              const previous = replay[seen]
              if (previous !== undefined) {
                if (cue.paragraphIndex !== previous.paragraphIndex || cue.text !== previous.text || cue.speakerKey !== previous.speakerKey) {
                  throw new Error('studio-stream-replay-mismatch')
                }
                seen += 1
                return
              }
              const index = this.cues.length
              if (!this.paragraphToCueIndex.has(cue.paragraphIndex)) this.paragraphToCueIndex.set(cue.paragraphIndex, index)
              this.cues.push({ ...cue, index })
              this.status = this.degraded ? 'degraded' : 'ready'
              break
            }
            case 'done':
              if (seen !== replay.length) throw new Error('studio-stream-replay-mismatch')
              this.complete = true
              this.status = this.degraded ? 'degraded' : 'ready'
              break
            case 'error': throw new Error(event.code)
          }
          this.emit()
        }, signal)
        if (!this.complete && !signal.aborted) throw new Error('studio-stream-interrupted')
        return
      } catch (error) {
        if (signal.aborted || this.complete) return
        if (attempt >= 1) throw error
      }
    }
  }

  async waitFor(select: () => DramaCue | undefined, signal: AbortSignal): Promise<DramaCue | null> {
    for (;;) {
      signal.throwIfAborted()
      const cue = select()
      if (cue !== undefined) return cue
      if (this.complete) return null
      if (this.status === 'error') throw new Error('studio-adaptation-failed')
      const change = this.changed.promise
      await new Promise<void>((resolve, reject) => {
        const abort = (): void => {
          const reason: unknown = signal.reason
          reject(reason instanceof Error ? reason : new Error(String(reason)))
        }
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
        void change.then(() => {
          signal.removeEventListener('abort', abort)
          resolve()
        })
      })
    }
  }
}
