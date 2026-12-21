import { defineFixture } from '../../fixture-kit'
import { Button } from './Button'
import { Notice } from './Notice'

export const tones = defineFixture({
  width: 520,
  render: () => (
    <div style={{ display: 'grid', gap: 8, padding: 16 }}>
      <Notice tone="info" role="status">模型目录已刷新。</Notice>
      <Notice
        tone="warn"
        role="status"
        action={<Button variant="quiet" size="sm">查看</Button>}
      >
        当前会话缺少工作区授权。
      </Notice>
      <Notice tone="bad" role="alert">读取会话失败。</Notice>
    </div>
  )
})
