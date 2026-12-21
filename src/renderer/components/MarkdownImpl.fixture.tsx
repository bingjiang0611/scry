import { defineFixture } from '../fixture-kit'
import MarkdownImpl from './MarkdownImpl'

const sample = [
  '## 会话摘要',
  '',
  '已完成 **3** 个改动，查看 `src/renderer/App.tsx`。',
  '',
  '| 检查 | 结果 |',
  '| --- | --- |',
  '| 单元测试 | 通过 |',
  '| 真实 App | 未运行 |',
  '',
  '```ts',
  'const answer = 42',
  '```'
].join('\n')

export const completed = defineFixture({
  width: 640,
  render: () => (
    <div style={{ padding: 16 }}>
      <div className="md">
        <MarkdownImpl>{sample}</MarkdownImpl>
      </div>
    </div>
  )
})
