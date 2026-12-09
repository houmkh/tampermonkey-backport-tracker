# Backport Tracker Userscript — 功能与实现总结

文件：`~/Downloads/backport-tracker.user.js`
运行环境：Tampermonkey，匹配 `https://github.com/*/*/pull/*`

---

## 一、整体功能

在 GitHub PR 页面的 sidebar 顶部注入一个 **Backports** 或 **Original PR** 区块，展示当前 PR 的所有 backport 情况，并提供一键复制摘要的功能。

根据当前页面是"主 PR"还是"backport PR"，区块有两种模式：

| 页面类型 | 区块标题 | 展示内容 |
|---|---|---|
| 主 PR（合入到 `next`/`main` 等）| **Backports** | 所有 backport 子 PR 的状态 |
| Backport PR | **Original PR** | 被 backport 的原始 PR |

---

## 二、判断"是否为 Backport PR"

`isBackportPrCandidate({ title, headBranch, baseBranch })` 满足以下任一条件即视为 backport PR：

1. **PR 标题**包含 `backport`（不区分大小写）
2. **head branch**（发起 PR 的源分支）名包含 `backport`
3. **base branch**（PR 的目标分支）以 `next/` 开头，或等于 `ai-master`

---

## 三、Backport PR 收集策略（三路来源）

扫描当前主 PR 页面，通过以下三个来源收集候选 backport PR，最终只接受自身满足 backport 判定的 PR：

### 来源 1：评论区
- 遍历所有评论块，筛选内容含 `backport` 的评论
- 从评论文本中提取 "backport to X" / "backport PR for X" 格式的目标分支名
- 收集评论里的所有 PR 链接，附上分支 hint

### 来源 2：Timeline 事件
- 遍历所有 `mentioned this` / `referenced this` 类型的 timeline 事件
- 只处理事件文本中包含 `backport` 的条目
- 收集事件内的 PR 链接

### 来源 3：页面上任意带 `[backport -> branch]` 格式标题的 PR 链接
- 覆盖 collapsed timeline 等 Source 2 漏掉的 bot 发布链接

### 最终过滤
候选 PR 被收集后，会发起 fetch 获取其自身页面，提取真实的 title / head branch / base branch，只有通过 `isBackportPrCandidate` 判定的 PR 才真正入表。

### 兜底：GitHub PR 搜索
同时对 `/{repo}/pulls?q=is:pr {prNumber}` 发起搜索请求（open/merged/closed 各一条），补充 timeline 被翻页折叠时漏掉的 backport PR。

---

## 四、CI 状态分类

对每个 open 状态的 backport PR，按顺序尝试以下接口获取 CI checks，再按下面的优先级设置 `ciStatus`：

1. **`/commit/<head_sha>/status-details?popover=true`**（新版，顺序为：先复用页面里已有的 `data-deferred-details-content-url`，否则用内嵌 JSON 的 `headSha`，再否则取页面里最后一个 commit 的 rollup 链接）
2. **`/pull/<n>/page_data/status_checks`**（旧部署 / 旧版 GHES 仍可用；2026-11 之后的 github.com 已返回 404，仅作兜底）

> 取 head commit 时不能简单用页面里第一个 `/commits/` 链接：旧版页面把时间线里的 commit 按「旧→新」排列，第一个往往不是 PR 的头提交，取末尾那个才正确。

| 优先级 | 条件 | ciStatus | 含义 |
|---|---|---|---|
| 1 | 普通测试有失败 | `test_fail` | 测试失败 |
| 2 | 有普通测试还在运行 | `pending` | 测试进行中 |
| 3 | 所有普通测试结束，且存在 manager approval check 但尚未 Approved | `ma_pending` | 等待 MA |
| 4 | 所有普通测试结束，但还有 workflow 等待维护者批准运行（fork PR 常见） | `pending` | 尚未真正开始跑 |
| 5 | 所有普通测试结束，且 manager approval 已 Approved 或根本不存在该 check | `success` | 全部通过 |

**注意**：manager approval 的非 Approved 状态（包括 `ACTION_REQUIRED`）统一归到 `ma_pending`，对外显示为 `WAITING MA`。如果压根没有 manager approval check，则不会再误报为 pending，而是和其他 checks 一起按通过处理。

---

## 五、PR 状态优先级（多 PR 同分支时）

同一个目标分支可能存在多个候选 PR，`shouldReplaceBranchEntry` 按以下顺序选最优：

1. 同一个 PR（相同 PR number）→ 允许覆盖（用于状态回填，解决 CLOSED 条目不更新的 bug）
2. 状态 rank 更高的优先：`MERGED(3) > OPEN(2) > CLOSED(1)`
3. 同 rank 时取 PR number 更大（更新）的

---

## 六、UI 渲染

每条 backport PR 显示为一行：

- 左侧：`#<number> <branch名>` 的可点击链接
- 右侧：状态 badge + 图标：

| ciStatus | 图标 | 颜色 |
|---|---|---|
| `fetching` | `LOADING` + 转动的 sync 图标 | 灰色 |
| `test_fail` | `FAIL` + ✕ | 红色 |
| `ma_pending` | `WAITING MA` + 盾牌 | 黄色 |
| `success` | `PASS` + ✓ | 绿色 |
| `pending` | `RUNNING` + 圆点 | 黄色 |
| `error` | `ERROR` + 感叹号三角 | 红色 |
| `closed` | 半透明 ✕ | — |
| `merged` | Merged 标签 + ✓ | 紫/绿 |
| `missing` | Missing 标签 | 黄色边框 |

区块底部有两个按钮：
- **Copy summary**：复制所有 backport PR 的状态摘要
- **Copy unmerged**：只复制还未 merge 的 open PR

复制格式：
```
{PR 标题}
[STATUS] branch: https://github.com/.../pull/...
```

open PR 的状态文案统一为：`FAIL` / `RUNNING` / `WAITING MA` / `PASS`。

---

## 七、生命周期与稳定性机制

| 机制 | 作用 |
|---|---|
| `MutationObserver` (domObserver) | 等待 sidebar 出现后再注入区块，无需固定延迟 |
| `MutationObserver` (sidebarObserver) | 监听 sidebar 子节点变化，React 重渲染后自动恢复区块 |
| `needsSectionRestore` 标志 | 避免 observer 触发时重复注入 |
| `shouldKeepRenderedList` | 侧边栏恢复时沿用已有列表，不重置为 loading 状态 |
| 5 秒 safety-net poll | 兜底检测主 PR 是否已 merge；backport 页在区块被移除时会重新注入 |
| Turbo/pjax/popstate 事件 + 1 秒 pathname 轮询 | SPA 路由切换时触发重新扫描（新版 React 客户端路由不一定触发 Turbo 事件） |
| hovercard fallback | DOM / 内嵌 JSON 都取不到 base 分支时，用 hovercard 的 `.commit-ref`（base 在前、head 在后）获取分支信息 |
| `hovercardFetched` 标志 | URL 未变化时防止重复发起 hovercard 请求 |
| `isScanning` 锁 | 防止并发扫描 |
| `scanGeneration` 扫描代次 | 换页时自增。慢扫描（例如上一页的 backport PR 还在加载）返回后若代次已变，就丢弃它的 DOM 写入，不会把上个 PR 的数据画到新页面 |
| `isScanning` 期间换页 | 不再直接丢弃导航：记下待办，等当前扫描释放锁后 300ms 重新 init |
| `copyTextSecurely` | 优先 `navigator.clipboard`，失败或不可用时退回 `execCommand('copy')`；都失败时按钮显示 `Copy failed`，不再无反馈 |

---

## 八、2026-11 新版 PR 页面（Overview）适配

GitHub 在 2026-11 上线了新的 PR Overview 页面（`?overview=true`，可通过页面右上角切换），大量 DOM 结构变化，旧版脚本因此完全不显示区块。适配要点：

| 用途 | 旧版 | 新版优先选择器 |
|---|---|---|
| 侧边栏（注入点） | `#partial-discussion-sidebar`、`.Layout-sidebar` | `[data-testid="sticky-sidebar"]` |
| PR 状态 | `#partial-discussion-header .State` | `[data-component="StateLabel"][data-status]`（`pullOpened` / `pullMerged` / `pullClosed` / `draft`） |
| base / head 分支 | `.commit-ref` | `[class*="baseBranchGroup"] [data-component="BranchName"]`、`[class*="headBranchGroup"] [data-component="BranchName"]` |
| 内嵌 JSON | `baseRefName` / `headRefName` | `payload.pullRequestsLayoutRoute.pullRequest`（含 `number`、`state`、`title`、`baseBranch`、`headBranch`、`headSha`） |
| PR 描述 | `.comment-body` | `section[aria-label="Description"] .markdown-body`；或 `payload.pullRequestsOverviewIndexRoute.description` |
| Labels | 带 `data-name` 的 `a` | `section[aria-label="Labels"] a[class*="IssueLabel"]`（标签名在 `text` 属性或链接文字里） |
| PR 列表搜索兜底 | 服务端渲染的 `/pull/` 链接 | `payload.repoPullsDashboardContentRoute.results` |
| CI 状态 | `/pull/<n>/page_data/status_checks`（返回 404） | `/commit/<head_sha>/status-details?popover=true` |
| CSS 颜色变量 | `--color-danger-fg` 等 | `--fgColor-danger` / `--bgColor-*-muted` / `--borderColor-*`，已用 `var(新变量, 旧变量)` 兜底 |

解析其他 PR 的页面时，脚本会带上 `?overview=false` 请求经典页面，因为经典页面仍由服务端渲染出完整的时间线、评论正文和 label 的 `data-name` 属性，解析更可靠。

### 排查方法

- 把 `const DEBUG = false;` 改成 `true`，控制台会打印 `[Backport Tracker]` 前缀的日志，包括识别出的 base/head 分支以及是否判定为 backport PR。
- 逐个试选择器，哪一行返回 `null` 或空数组就是那块定位失效了：

  ```js
  document.querySelector('[data-testid="sticky-sidebar"]')                                 // 侧边栏
  document.querySelector('[data-component="StateLabel"]')?.dataset.status                  // pullOpened / pullMerged / ...
  [...document.querySelectorAll('[data-component="BranchName"]')].map(e => e.textContent)  // [base, head]
  [...document.querySelectorAll('section[aria-label="Labels"] a[class*="IssueLabel"]')].map(e => e.getAttribute('text') || e.textContent.trim())
  JSON.parse(document.querySelector('script[data-target="react-app.embeddedData"]').textContent)
      .payload.pullRequestsLayoutRoute.pullRequest                                          // 内嵌 PR 数据
  ```
- 在 Network 面板里搜 `status-details`、`hovercard`、`pulls?q=`，确认都返回 200。

---

## 九、多版本兼容性验证

改动同时覆盖三代页面结构，用真实页面录制做回归：

| 页面版本 | 录制来源 | 注入点 |
|---|---|---|
| 旧版（2025） | `Mergifyio/browser-extension` 的 `github_dom_2025_02` 录制 | `#partial-discussion-sidebar` |
| 新版经典视图（2026-11） | github.com 真实页面 | `#partial-discussion-sidebar` / `#pr-conversation-sidebar` |
| 新版 Overview（2026-11，`?overview=true`） | `github_dom_2026_07` 录制 | `[data-testid="sticky-sidebar"]` |

选择器常量（`SIDEBAR_SEL`、`STATE_BADGE_SEL`、`BASE_BRANCH_SEL`、`HEAD_BRANCH_SEL` 等）都是「新规则在前、旧规则在后」，所以在旧页面上一路回退到旧选择器。

**旧页面取 head commit 的坑**：旧版把时间线 commit 按「旧→新」排列，页面里第一个 `/commits/` 链接通常不是 PR 头提交。正确做法是复用页面自己渲染的 per-commit rollup 链接（`data-deferred-details-content-url` / `commit_status_icon?oid=`）并取**最后一个**。

浏览器端验证（jsdom 覆盖不到的部分）：真实 Chrome + 请求拦截，覆盖真实渲染、MutationObserver 重注入、Primer CSS 变量取色、剪贴板内容、刷新按钮、SPA 换页、以及剪贴板被拒时的降级提示。
