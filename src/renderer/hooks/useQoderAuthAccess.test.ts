import { describe, expect, it, vi } from 'vitest'
import { qoderAuthAccessAttention } from './useQoderAuthAccess'

describe('qoderAuthAccessAttention', () => {
  const handlers = { onOpenSettings: vi.fn(), onRecheck: vi.fn() }

  it('stays hidden when Qoder credentials are readable, missing, or unknown', () => {
    for (const snapshot of [null, { status: 'ok', canOpenSystemSettings: false, credentialPath: '/home/.qoder/.auth/user' }, { status: 'missing', canOpenSystemSettings: false, credentialPath: '/home/.qoder/.auth/user' }]) {
      expect(qoderAuthAccessAttention(snapshot as never, { ...handlers, checking: false })).toBeUndefined()
    }
  })

  it('offers the exact macOS Settings pane and a recheck after a system denial', () => {
    const item = qoderAuthAccessAttention(
      { status: 'denied', canOpenSystemSettings: true, credentialPath: '/home/.qoder/.auth/user' },
      { ...handlers, checking: false }
    )
    expect(item).toMatchObject({
      key: 'qoder-auth-access',
      tone: 'warn',
      title: 'Qoder 登录数据被系统拦截',
      action: { label: '打开系统设置', primary: true },
      secondaryActions: [{ label: '重新检查', disabled: false }]
    })
    expect(item?.detail).toContain('文件与文件夹')
    item?.action?.onClick()
    item?.secondaryActions?.[0]?.onClick?.()
    expect(handlers.onOpenSettings).toHaveBeenCalledOnce()
    expect(handlers.onRecheck).toHaveBeenCalledOnce()
  })

  it('offers only a recheck when the denial is not a macOS App Data grant', () => {
    const item = qoderAuthAccessAttention(
      { status: 'denied', canOpenSystemSettings: false, credentialPath: '/custom/qoder/.auth/user' },
      { ...handlers, checking: true }
    )
    expect(item?.action).toBeUndefined()
    expect(item?.detail).toContain('/custom/qoder/.auth/user')
    expect(item?.secondaryActions).toEqual([
      { label: '正在检查…', onClick: expect.any(Function), disabled: true }
    ])
  })
})
