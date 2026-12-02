import { readdir, rm, stat, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import type { DramaCue, DramaStrategy } from '../../shared/wire.js'
import { CorruptJsonError, readJson, writeJsonAtomic } from '../cache/storage.js'
import { dramaHash } from './book-cast.js'

const SCRIPT_LIMIT = 80
const CACHE_VERSION = 1

export type SemanticCue = Pick<DramaCue, 'paragraphIndex' | 'speakerKey' | 'text' | 'speechInstruction' | 'pauseAfterMs' | 'fallback'>
export type ScriptParagraph = { cues: SemanticCue[]; degraded?: string }
export interface DramaScriptKey {
  bookKey: string
  sourceId: string
  chapterIndex: number
  chapterContentHash: string
  strategy: DramaStrategy
}
interface StoredScript {
  version: number
  complete: boolean
  paragraphs: Record<string, ScriptParagraph>
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'
const empty = (): StoredScript => ({ version: CACHE_VERSION, complete: false, paragraphs: {} })

export class DramaScriptCache {
  private tail: Promise<unknown> = Promise.resolve()
  private readonly dir: string
  private readonly limit: number

  constructor(dir: string, limit = SCRIPT_LIMIT) { this.dir = dir; this.limit = limit }

  private file({ bookKey, sourceId, chapterIndex, chapterContentHash, strategy }: DramaScriptKey): string {
    return join(this.dir, dramaHash(bookKey) + '-' + dramaHash(JSON.stringify([sourceId, chapterIndex, chapterContentHash, strategy])) + '.json')
  }

  private serial<T>(apply: () => Promise<T>): Promise<T> {
    const result = this.tail.then(apply)
    this.tail = result.catch(() => undefined)
    return result
  }

  private async read(file: string): Promise<StoredScript> {
    try {
      const value = await readJson<unknown>(file, null)
      if (typeof value === 'object' && value !== null && 'version' in value && value.version === CACHE_VERSION
        && 'paragraphs' in value && typeof value.paragraphs === 'object' && value.paragraphs !== null) return value as StoredScript
      return empty()
    } catch (error) {
      if (!(error instanceof CorruptJsonError)) throw error
      await rm(file, { force: true })
      return empty()
    }
  }

  get(key: DramaScriptKey): Promise<StoredScript> {
    return this.serial(async () => {
      const file = this.file(key)
      const value = await this.read(file)
      if (Object.keys(value.paragraphs).length > 0) {
        const now = new Date()
        await utimes(file, now, now)
      }
      return value
    })
  }

  put(key: DramaScriptKey, update: Record<string, ScriptParagraph>, totalParagraphs: number, signal: AbortSignal): Promise<void> {
    return this.serial(async () => {
      signal.throwIfAborted()
      const file = this.file(key)
      const previous = await this.read(file)
      const paragraphs = { ...previous.paragraphs, ...update }
      signal.throwIfAborted()
      await writeJsonAtomic(file, { version: CACHE_VERSION, complete: Object.keys(paragraphs).length === totalParagraphs, paragraphs })
      const entries = await this.entries()
      if (entries.length <= this.limit) return
      const dated = await Promise.all(entries.map(async name => ({ name, mtime: (await stat(join(this.dir, name))).mtimeMs })))
      dated.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name))
      await Promise.all(dated.slice(this.limit).map(({ name }) => rm(join(this.dir, name), { force: true })))
    })
  }

  clear(key: DramaScriptKey): Promise<void> {
    return this.serial(() => rm(this.file(key), { force: true }))
  }

  forget(bookKey: string): Promise<void> {
    return this.serial(async () => {
      const prefix = dramaHash(bookKey) + '-'
      const entries = await this.entries(true)
      await Promise.all(entries.filter(name => name.startsWith(prefix)).map(name => rm(join(this.dir, name), { force: true })))
    })
  }

  private async entries(includeBackups = false): Promise<string[]> {
    try {
      const entries = await readdir(this.dir, { withFileTypes: true })
      return entries.filter(entry => entry.isFile() && (includeBackups || entry.name.endsWith('.json'))).map(entry => entry.name)
    } catch (error) {
      if (missing(error)) return []
      throw error
    }
  }
}
