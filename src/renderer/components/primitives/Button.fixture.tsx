import { defineFixture } from '../../fixture-kit'
import { Button } from './Button'

export const variants = defineFixture({
  width: 360,
  render: () => (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', padding: 16 }}>
      <Button>取消</Button>
      <Button variant="primary">保存</Button>
      <Button variant="quiet">跳过</Button>
      <Button variant="danger">删除</Button>
      <Button size="sm">复制</Button>
      <Button variant="primary" disabled>运行中</Button>
    </div>
  )
})
