import { readdir, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { DramaScriptCache } from '../../../src/services/tts/drama-script-cache.js'
import type { DramaScriptKey } from '../../../src/services/tts/drama-script-cache.js'
import { makeTempDir } from '../../temp-dir.js'

it('剧本可以从跳段窗口逐步补齐，重启可读，访问提升磁盘淘汰顺序', async () => {
  const dir = await makeTempDir('novel-drama-cache-')
  const scripts = new DramaScriptCache(dir, 2)
  const key = (chapterIndex: number): DramaScriptKey => ({
    chapterIndex, bookKey: 'book', sourceId: 'local', chapterContentHash: 'stable', strategy: 'auto',
  })
  const signal = new AbortController().signal
  const row = (paragraphIndex: number) => ({
    [paragraphIndex]: { cues: [{ paragraphIndex, text: '原文', pauseAfterMs: 100, speakerKey: 'speaker' }] },
  })
  await scripts.put(key(0), row(1), 2, signal)
  expect(await new DramaScriptCache(dir).get(key(0))).toMatchObject({ complete: false, paragraphs: row(1) })
  await scripts.put(key(0), row(0), 2, signal)
  await scripts.put(key(1), row(0), 1, signal)
  await Promise.all((await readdir(dir)).map(file => utimes(join(dir, file), new Date(0), new Date(0))))
  expect((await scripts.get(key(0))).complete).toBe(true)
  await scripts.put(key(2), row(0), 1, signal)
  expect((await scripts.get(key(1))).paragraphs).toEqual({})
  expect((await scripts.get(key(0))).paragraphs).toEqual({ ...row(0), ...row(1) })
  await scripts.forget('book')
  expect(await readdir(dir)).toEqual([])
})
