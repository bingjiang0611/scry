import { defineFixture } from '../../fixture-kit'
import { EmptyState } from './EmptyState'

export const page = defineFixture({
  width: 560,
  render: () => (
    <EmptyState
      size="page"
      picture="alert"
      title="还没有会话"
      description="从左侧选择项目后开始对话。"
      actions={[{ label: '新建会话', intent: 'primary', onClick: () => {} }]}
    />
  )
})
