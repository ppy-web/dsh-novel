import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { NARRATOR_SPEAKER_KEY } from '../../shared/wire.js'
import type { BookCastEdit, BookCastMember, BookCastView, DramaCue, StudioRolesView } from '../../shared/wire.js'
import { backupPathOf, createDebouncedWriter, readJson } from '../cache/storage.js'
import { InvalidRequestError, TtsSynthesisError } from '../http/errors.js'
import { lruGet, lruSet } from '../http/lru.js'

const CAST_MEMORY_LIMIT = 80

export const dramaHash = (value: string): string => createHash('sha256').update(value).digest('hex')

const emptyCast = (bookKey: string): BookCastView => ({
  bookKey, revision: 0, narratorRoleId: null, members: [], updatedAt: 0,
})

export class BookCastRegistry {
  private readonly writer = createDebouncedWriter()
  private readonly views = new Map<string, BookCastView>()
  private readonly dir: string
  private tail: Promise<unknown> = Promise.resolve()

  constructor(dir: string) { this.dir = dir }

  private file(bookKey: string): string { return join(this.dir, dramaHash(bookKey) + '.json') }

  private serial<T>(apply: () => Promise<T>): Promise<T> {
    const result = this.tail.then(apply)
    this.tail = result.catch(() => undefined)
    return result
  }

  private async load(bookKey: string): Promise<BookCastView> {
    const known = lruGet(this.views, bookKey)
    if (known !== undefined) return known
    const file = this.file(bookKey)
    await this.writer.flush(file)
    const view = await readJson(file, emptyCast(bookKey))
    if (view.bookKey !== bookKey || !Array.isArray(view.members) || !Number.isSafeInteger(view.revision)) {
      throw new Error('Invalid book cast on disk')
    }
    lruSet(this.views, bookKey, view, CAST_MEMORY_LIMIT)
    return view
  }

  get(bookKey: string): Promise<BookCastView> { return this.serial(() => this.load(bookKey)) }

  private async update(view: BookCastView, members: BookCastMember[], persist = false): Promise<BookCastView> {
    const next: BookCastView = {
      ...view, members, revision: view.revision + 1, updatedAt: Date.now(),
      narratorRoleId: members.find(member => member.speakerKey === NARRATOR_SPEAKER_KEY)?.roleId ?? null,
    }
    const file = this.file(view.bookKey)
    void this.writer.schedule(file, next)
    if (persist) await this.writer.flush(file)
    lruSet(this.views, view.bookKey, next, CAST_MEMORY_LIMIT)
    return next
  }

  merge(bookKey: string, discovered: readonly BookCastMember[], signal: AbortSignal): Promise<BookCastView> {
    return this.serial(async () => {
      signal.throwIfAborted()
      const view = await this.load(bookKey)
      signal.throwIfAborted()
      const members = new Map(view.members.map(member => [member.speakerKey, member]))
      const previousSize = members.size
      for (const member of discovered) {
        if (!members.has(member.speakerKey)) members.set(member.speakerKey, member)
      }
      return members.size === previousSize ? view : this.update(view, [...members.values()])
    })
  }

  edit(edit: BookCastEdit, catalog: StudioRolesView): Promise<BookCastView> {
    return this.serial(async () => {
      const view = await this.load(edit.bookKey)
      const member = view.members.find(row => row.speakerKey === edit.speakerKey)
      const role = catalog.roles.find(row => row.id === edit.roleId && row.ready)
      if (typeof edit.roleId === 'string' && role === undefined) {
        throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', 'studio-role-unavailable')
      }
      const base: BookCastMember | undefined = member ?? (edit.speakerKey === NARRATOR_SPEAKER_KEY && role !== undefined
        ? { speakerKey: NARRATOR_SPEAKER_KEY, displayName: '旁白', roleId: role.id, color: role.color }
        : undefined)
      if (base === undefined) throw new InvalidRequestError('本书角色尚未出现')
      const next = { ...base }
      if (role !== undefined) {
        next.roleId = role.id
        next.locked = true
        delete next.adHocVoiceDesignPrompt
      } else if (edit.roleId === null) {
        delete next.locked
      }
      if (edit.aliases !== undefined) next.aliases = [...new Set(edit.aliases.map(alias => alias.trim()))]
      const members = member === undefined ? [next, ...view.members] : view.members.map(row => row === member ? next : row)
      return this.update(view, members, true)
    })
  }

  forget(bookKey: string): Promise<void> {
    return this.serial(async () => {
      const file = this.file(bookKey)
      await this.writer.flush(file)
      await Promise.all([rm(file, { force: true }), rm(backupPathOf(file), { force: true })])
      this.views.delete(bookKey)
    })
  }

  async flush(): Promise<void> { await this.tail; await this.writer.flush() }
}

/** The cached speaker stays bound to the book, even when its voice is temporarily unavailable. */
export function voiceFor(member: BookCastMember, cast: BookCastView, catalog: StudioRolesView): Pick<DramaCue, 'roleId' | 'roleName' | 'roleColor' | 'adHocVoiceDesignPrompt'> {
  const ready = catalog.roles.filter(role => role.ready)
  const narrator = member.speakerKey === NARRATOR_SPEAKER_KEY
  const savedId = narrator ? cast.narratorRoleId ?? member.roleId : member.roleId
  const role = ready.find(item => item.id === savedId)
    ?? ready.find(item => narrator && item.isNarrator)
    ?? ready.find(item => member.gender !== undefined && item.gender === member.gender && item.age === member.age)
    ?? ready.find(item => member.gender !== undefined && item.gender === member.gender)
    ?? ready[0]
  if (role === undefined) throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', 'studio-no-ready-roles')
  return {
    roleId: role.id, roleName: member.displayName, roleColor: member.color,
    ...(catalog.hasVoiceDesign && member.adHocVoiceDesignPrompt ? { adHocVoiceDesignPrompt: member.adHocVoiceDesignPrompt } : {}),
  }
}
