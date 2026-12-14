# Scry UI 图标改稿

状态：**已落地**。`Icon.tsx` 的 48 个 path 已按本稿重写，`icon-geometry.test.tsx` 把 keyline 变成断言。

四个待定项已在 2026-12-07 定稿：`box` 用层叠符号、`settings` 用双滑杆、`square` 用实心、48 个 path 内联不依赖 `kubai-icons-react`。

## 为什么改

`Icon.tsx` 原来头部注释写着「path 来自高保真蓝本的 `<svg class="ico">`，照搬不改；新增图标也从蓝本取」。结果是 48 个 path 各自来源，没有共同的几何约束。逐个数过之后，有真实缺陷的是下面这些，不是审美口味问题：

| name | 缺陷 | 证据 |
|---|---|---|
| `filter` | 三条等长横线，语义其实是汉堡菜单 | `M3 12h18M3 6h18M3 18h18`，14px 下和 ≡ 无法区分 |
| `globe` | 用两段固定弧冒充经线 | `M12 3c3 3 3 15 0 18`，渲染成一条缝而不是椭圆 |
| `branch` | 右侧弧收不回来 | `M8 8h4a6 6 0 0 0 6-6v3`，终点不在节点上 |
| `box` | 与 `cube` 在 14px 下几乎同形 | 两者都是六边形轮廓，`box` 差一条棱 |
| `tool` | 读成回形针 | 单条螺旋 path，无开口钳头 |
| `settings` | 24 齿齿轮在 11/14px 下成一团 | 见 `raster.html` 的 `settings` 行 |
| `info` | 圆 r10 顶满 2..22，比 `clock` 的 r9 大一圈 | 同尺寸下 `info` 明显大于 `clock` |
| `alert` | 三角形出血到 1.8..22.2，圆角靠路径模拟 | 超出 2..22 live area |
| `agents` | 天线耳朵顶到 x=1/23 | `M3 11H1m22 0h-2`，破 live area |
| `file`/`send`/`lock`/`image` | 各自出血或偏心 | `file` 顶 2..22；`lock` 11..22 偏下；`image` 山线压在边框上 |
| `grid`/`overview` | 直角矩形，与全站 round join 冲突 | `M4 5h7v6H4z` 类路径无 rx |
| `square` | 「停止」用描边方块 | 11px 下读不出停止语义 |

## 定下的 keyline

- `viewBox` 24×24，`stroke 1.5`，round cap + round join（沿用 `styles-theme-shell.css` 现有声明，不改 CSS）
- live area 2..22
- 闭合箱体 3..21（18px），圆角 `r2`
- 圆 `r9`（3..21）
- 开放符号（plus / check / x）横向 14px，caret 6×12
- 11px 尺寸下最多 3 笔画；更细的结构必须挪到 `ico-lg`（18px）

改动分三档：**保留 10**（已在 keyline 上）、**校正 17**（同一构想，几何归位）、**重画 21**（构造错误或语义错误）。

## 动效：跟状态，不做悬停装饰

Kubai Icons 的核心卖点是每个图标一个 hover 动效。Scry 是密集工作台，同屏几十个图标，全量 hover 动效会变成噪音和合成层开销。方向是只让**本来就代表一次状态变化**的图标动：

- `refresh`：运行中整圈转，停下落回整圈 —— 复用已有 `TurningIcon` 的 `data-phase` 机制
- `check`：选中瞬间描边长出来，不缩放（避免版面跳动）
- `chevronRight`：只用于「展开」入口时右移 2px，折叠态不做反向动效
- `pin`：置顶后弹一下
- `alert`：新告警抬 1.5px，持续告警不重复动

全部复用 `motion.css` 现有 token（`--duration-hover 120ms`、`--ease-out-strong`、`--ease-overshoot`），并跟随 `prefers-reduced-motion: reduce`（`motion.ts` 已有 `subscribeReducedMotion`）。

**这部分尚未落地**：动效要接到具体调用点和状态上，牵涉 `RefreshControl`、展开态、置顶动作等，比换几何面大。`compare.html` 里有可悬停的演示，作为后续单独一批的输入。

## 文件

| 文件 | 用途 |
|---|---|
| `compare.html` | 主设计稿：48 个 before/after + keyline + 动效演示 + 决策记录 |
| `raster.html` | 14px / 11px 真实像素（nearest-neighbour 放大 4x），用来验小尺寸可辨性 |
| `index.html` | 现状审计：48 个旧图标 + 网格，按调用点排序 |
| `next-icons.mjs` | 改稿的 path 正文（`kind` + `note` + `d`），已与 `Icon.tsx` 逐字核对 |
| `current-icons.json` | **改版前**的几何，脚本提取，不手抄 |
| `verify-migration.mjs` | 断言 `Icon.tsx` 与 `next-icons.mjs` 逐字一致 |
| `build-*.mjs` | 生成上面三个页面 |
| `extract-current.mjs` | 提取 `Icon.tsx` 几何；`current-icons.json` 是改版前的记录，脚本会拒绝覆盖，除非加 `--force` |

本地查看：`python3 -m http.server 8977`，然后开 `http://127.0.0.1:8977/compare.html`。

## 落地结果

| 检查 | 结果 |
|---|---|
| `verify-migration.mjs` | 48 个图标与定稿逐字一致 |
| `icon-geometry.test.tsx` | 4 条断言通过；故意把 `plus` 改成 `y=24` 时按预期报 `plus <path> reaches 12,24` |
| `npx vitest run src/renderer` | 161 文件 / 1466 测试全部通过 |
| `npm run typecheck:web` | 退出 0 |
| `npm run design:audit` | no findings |
| `npm run check:source-comments` | 无新增散文注释 |

### 一个被测试拦下的多余改动

改稿最初把 `arrowUp` 的箭头从 14px 宽收到 12px 宽。它本来没有缺陷（`5..19` 已在 live area 内，且 14px 正好符合开放符号规则），结果两个渲染测试把旧 path 写死，直接失败。结论是撤回到原几何 —— 不是去改测试迁就改动。这条记在这里，是因为「顺手统一」正是下一次几何漂移的起点。

## 已知局限

- 小尺寸结论来自 `raster.html` 的 canvas 光栅化 + 4x 放大，不是真实 Electron 渲染。App 内实际观感还需要在 temp `userData` 的 test 实例里看侧栏、pinned summary、composer 三处。
- 只改了应用内 UI 图标。应用图标（`build/icon.png`、iOS `AppIcon-1024.png`）仍是橙红渐变 + 薄荷绿 Y 分子的旧拟物风，和 `DESIGN.md` 的中性灰/蓝强调不符；本轮不涉及。
- 动效幅度是按 `motion.css` 现有 token 给的初值，没在运行态里调过手感。动效本身未实现。