// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DramaSettings } from '../../../src/client/tts/DramaSettings.js'
import { ttsPlayer } from '../../../src/client/tts/player.js'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('录音棚缺席时仍可选择单人朗读，并解释为何多角色不可用', () => {
  render(<DramaSettings studio={{ state: 'absent' }} state={ttsPlayer.get()} />)
  const solo = screen.getByRole<HTMLButtonElement>('button', { name: '单人朗读' })
  const drama = screen.getByRole<HTMLButtonElement>('button', { name: '多角色演绎' })
  expect(solo.disabled).toBe(false)
  expect(drama.disabled).toBe(true)
  expect(screen.getByText('安装音色工坊后即可使用多角色演绎。')).toBeTruthy()
})

it('角色表可换绑音色、保存别名，并从当前章发起重编排', async () => {
  const cast = {
    bookKey: 'book', revision: 1, narratorRoleId: null, updatedAt: 1,
    members: [{ speakerKey: 'lin', displayName: '林青', color: '#112233', roleId: 'old' }],
  }
  const roles = {
    health: { state: 'ready' }, hasVoiceDesign: false,
    roles: [
      { id: 'old', name: '旧音色', provider: 'xiaomi', ready: false, unavailableReason: 'api-key-not-configured' },
      { id: 'new', name: '林间', provider: 'moss', ready: true },
    ],
  }
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    const value = init?.method === 'PUT'
      ? { ...cast, revision: 2, members: [{ ...cast.members[0], roleId: 'new', locked: true }] }
      : path.includes('/roles') ? roles : path.endsWith('/recast') || path.includes('/archive-status') ? null : cast
    return new Response(JSON.stringify({ ok: true, value }))
  })
  vi.stubGlobal('fetch', fetcher)
  render(<DramaSettings studio={{ state: 'ready', hasLlm: true }} state={{
    ...ttsPlayer.get(), bookKey: 'book', sourceId: 'source', chapterIndex: 1, paragraphCount: 3, listenMode: 'drama',
  }} />)
  fireEvent.click(screen.getByRole('button', { name: '本书角色表' }))
  const select = await screen.findByRole<HTMLSelectElement>('combobox', { name: '为林青选择音色' })
  expect(select.value).toBe('old')
  expect([...select.options].find(option => option.value === 'old')?.disabled).toBe(true)
  fireEvent.change(select, { target: { value: 'new' } })
  fireEvent.change(screen.getByRole('textbox', { name: '别名' }), { target: { value: '小林' } })
  const save = screen.getAllByRole<HTMLButtonElement>('button', { name: '保存' }).find(button => !button.disabled)
  if (save === undefined) throw new Error('Expected an enabled Save button')
  fireEvent.click(save)
  expect(await screen.findByText('已锁定')).toBeTruthy()
  const request = fetcher.mock.calls.find(([, init]) => init?.method === 'PUT')?.[1]
  expect(typeof request?.body === 'string' ? JSON.parse(request.body) as unknown : null).toEqual({
    bookKey: 'book', speakerKey: 'lin', roleId: 'new', aliases: ['小林'],
  })
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '存入录音棚' }).disabled).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: '重新编排本章' }))
  await waitFor(() => {
    const init = fetcher.mock.calls.find(([path]) => path.endsWith('/recast'))?.[1]
    expect(typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : null).toEqual({
      bookKey: 'book', sourceId: 'source', chapterIndex: 1, strategy: 'auto',
    })
  })
})
