# Open Artifacts 可编辑作品

## Sub-features

- 新建作品：设计稿、文档、幻灯片；输入名称后「创建并打开」。
- 编辑器：双击画板/幻灯片文字编辑、最大化右侧工作区、自动保存。
- 打开与重用：从「可编辑作品」重新打开，或添加项目文件到编辑器。
- 本机服务：首次创建/打开时启动随 App 打包的 Open Artifacts 服务。
- 落盘与删除：文件存到 `userData/open-artifacts/projects/<会话 ID>/`；删除会话同步删除目录，工作区原件保留，编辑器修改不发给 Agent。

## How to get to it (user POV)

在会话右侧 `＋` →「Artifacts」，点「新建作品」选设计稿/文档/幻灯片，填名称后「创建并打开」。在作品上双击文字编辑；点最大化扩展右侧；稍后从「可编辑作品」重开。

## 怎么验证

- 单测：`npx vitest run src/main/open-artifacts-runtime.test.ts src/main/open-artifacts-origins.test.ts src/main/artifact-store.test.ts`
- 真实 App：`npm run build && npm run test:open-artifacts:prebuilt`。有打包产物时再跑 `npm run test:open-artifacts:packaged`，验证 ASAR 资源路径。
- 核对副作用：首次打开确实启动服务；编辑后等待自动保存，检查 `userData/open-artifacts/projects/<会话 ID>/` 的文件内容；关闭并重开后内容仍在。
- 退出 App 前等待最后一次保存，重开读回最后修改；编辑作品不产生 Agent 消息或 Provider 调用。
- 删除会话后对应 `open-artifacts/projects/<会话 ID>/` 目录消失，工作区原文件仍在。

## Gotchas

- 编辑器画面出现或「已保存」提示不算通过；要读磁盘文件并重开验证，尤其退出前最后一次修改。
- 只用 dev 布局通过不能证明打包版；打包资源、CSP 和 origin 检查要单独跑。
- 首次打开起独立本机服务，服务没起来要显示错误，不能留下空白编辑器。
- 可编辑作品和旧版只读 Artifacts 快照是两种数据，别拿快照存在替代编辑器落盘。
- 编辑器不会把修改发给 Agent；不要把「文件变了」误认为 Agent 收到上下文。
- 服务启动失败或文件读不到时保留明确错误，不要自动退回只读预览冒充成功。
