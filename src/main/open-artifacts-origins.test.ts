import { describe, expect, it } from 'vitest'
import { editorRequests } from './open-artifacts-runtime'
import { editorInput } from '../shared/artifacts'

const shell = 'http://127.0.0.1:4801'
const type = 'http://docs.type.localhost:4801'
const url = shell + '/a/art_example?ticket=one'
const origins = [shell, type, 'http://localhost:4801', 'https://example.com']

describe('Open Artifacts editor boundary', () => {
  it('limits the top frame to the issued URL and other requests to the two registered local origins', () => {
    const allows = editorRequests({ url, origins })
    expect(allows(url, true)).toBe(true)
    expect(allows(url + '2', true)).toBe(false)
    expect(allows(type + '/editor', true)).toBe(false)
    expect(allows(type + '/editor', false)).toBe(true)
    expect(allows('ws://127.0.0.1:4801/socket', false)).toBe(true)
    for (const target of ['http://localhost:4801', 'https://example.com', 'file:///etc/hosts', 'http://127.0.0.1:4802',
      'http://docs.type.localhost.evil.test:4801', 'http://design.type.localhost:4801', 'ws://other.test:4801']) {
      expect(allows(target, false)).toBe(false)
    }
  })

  it('rejects nonlocal, unregistered and non-artifact views', () => {
    for (const target of ['https://example.com/a/art_1', shell + '/', shell + '/a/art_1/extra', 'http://127.0.0.1:4802/a/art_1']) {
      expect(() => editorRequests({ url: target, origins })).toThrow()
    }
  })

  it('only creates supported types with a bounded title', () => {
    expect(editorInput('docs', ' 标题 ')).toEqual({ kind: 'docs', title: '标题' })
    expect(() => editorInput('page', 'Untitled')).toThrow()
    expect(() => editorInput('slides', ' '.repeat(2))).toThrow()
    expect(() => editorInput('design', 'a'.repeat(161))).toThrow()
  })
})
