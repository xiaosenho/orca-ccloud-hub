# CCloud Hub (`orca-ccloud-hub`)

Orca 侧边栏导航插件，让后端研发在切换或选择本地代码仓库时，一键直达该项目的 **测试/正式环境鲸云控制台、Apollo 配置中心、GitLab 代码仓库、日志查询与 APM 监控入口**，并在缺少 `ccloud-cli`、未登录或缺少 `.ccloud.yml` 时提供清晰的快速引导。

## 核心能力

- **工作区 Auto 联动 & 手动项目切换**：聚合 `project.list` + `workspace.list`，按 `projectId` / `realpath` 去重；主标题始终为仓库名（分支仅作次级标签）；监听 `workspace.changed` 严格按 `workspaceId|branch` 去重 + 90ms 防抖；切工作区时 **0 次 CLI spawn、0 次写盘**。
- **毫秒级纯本地首屏**：
  - 只读解析 `.git/config` 与 `.git/HEAD`（兼容普通仓库与 Git worktree），归一化 SCP SSH、`ssh://`、`https://`、`http://` 多种 remote 格式，提供仓库主页 / Merge Requests / Pipelines 快捷打开与复制。
  - 零依赖本地解析 `.ccloud.yml`（含 `mtimeMs`/`size` 缓存，隔离嵌套 `resources:` 字段），按 **测试环境** 与 **正式环境 (PRO 红色警示)** 分组展示，支持环境筛选与关键词过滤。
- **异步按需拉取 Apollo 与运维入口**：
  - 通过 `execFile` 数组传参调用 `ccloud-cli app comprehensive`（并发上限 2、超时 15s、支持项目切换取消与防竞态 token），结果写入内存 + `orca.storage` 20 分钟 TTL 缓存。
  - 仅提取白名单字段（`apolloAppId`、`apolloUrl`、`logSystemUrl`、按 `appUrl` origin 解析后的 `apmUrl` 及可折叠次级监控入口），绝不缓存、透传或打印 `envConfigList` 等敏感配置。
- **非阻塞环境检测与快速初始化向导**：
  - 自动探测 `ccloud-cli` 是否安装及登录状态（`[AUTH_REQUIRED]`），检测失败绝不阻塞本地 GitLab 卡和已有 `.ccloud.yml` 渲染。
  - 提供一键复制的 CVTE 内部 npm/pnpm 安装命令、`ccloud-cli auth login` 命令；缺 `.ccloud.yml` 时自动检测是否缺少标准 SCP SSH remote（给出 `git remote add ccloud ...` 命令），并提供手动触发的「初始化 `.ccloud.yml`」按钮。
- **HTML Webview 面板（方案 B）**：`src/panel.html` + `src/panel.js` + `src/panel.css` 是唯一挂载入口。UI 字体继承 Orca `--orca-font-sans`，等宽字体（Tag、IP、数据库地址、日志等）按 Orca 编辑器 `editor.readTypography` 的 `cssFontFamily` 同步到 `--hub-mono`，字号以 `--hub-font-scale`（`fontSize / 13`，限制在 `0.8–1.5`）统一缩放并监听 `theme` / `editor.typography.changed` 事件；颜色在真实 `--orca-*` 主题变量之外，为浅/深色显式定义语义色（`--hub-success`、`--hub-warn`、`--hub-dev`、`--hub-fat`、日志前景/背景等），补足宿主未提供的 `--orca-success` / `--orca-warning`，并支持 `prefers-reduced-motion`、键盘焦点与对话框焦点陷阱。
- **状态持久化**：界面状态（选中项目 `__selected`、Tab、环境筛选、搜索词、展开服务与当前环境）通过 `orca.storage` 读写 `ccloud-hub:webview:v4`，不使用 `localStorage`；刷新视图时保留未提交输入、滚动位置与焦点。
- **服务 / 构建分 Tab 与互斥抽屉**：顶栏为单行仓库条（单一仓库路径复制入口与去重后的 Apollo 入口）；服务默认仅展开一个，其余折叠显示健康状态与环境点；构建 Tab 默认展示两行精简卡（模板名/构建徽标/一键构建 + 可点击状态行/复制 Tag/详情与日志），完整镜像与限高日志在任务抽屉中按需加载；模板较多时通过“+ 搜远端”按需调用 `hub.searchBuildTemplates` 合并结果，零模板时默认展开远端搜索。部署、推镜像、本地调试、路由、数据库、版本、灰发、容器监控与任务日志使用互斥抽屉，写操作均二次确认；PRO 环境禁止发布/调试/推镜像，版本、灰发与数据库变更只读或强制 DBA 审批；跨 Tab/项目切换时清理旧 Toast，Toast 自动消失且不遮挡底部卡片或抽屉操作区。
- **数据库变更安全流程**：SQL 预审（`hub.auditDatabaseSql`）、`CREATE INDEX` 风险提示、PRO 强制 DBA 审批、提交后锁定防重复提交，并在结果不确定（`started_unconfirmed` / `outcome_unknown`）时仅允许只读状态查询。
- **安全边界与最小权限**：
  - 声明 `workspace:read`、`storage:own` 与 `workspace:write` 三项最小 capabilities（写权限仅用于在 Orca 内聚焦/打开对应工作区）。
  - 显式 `path` 严格经 `realpath` 校验必须属于本地 `project.list` / `workspace.list`。
  - 所有外部跳转链接严格校验仅允许 `http:` / `https:` 协议，经 Orca 官方 `shell.openExternal`（用户手势触发）打开。

## 本地验证与试用

```bash
# 校验 manifest 与 host API
orca plugin validate . --json

# Webview 语法检查
node --check src/panel.js

# 运行单元测试、Worker 测试、Webview 静态门禁与真实浏览器 --quick 行为审计
# （无 Chrome 时行为审计自动跳过；Worker 测试覆盖 Feature 1b 的 6 个灰发/版本/流量 RPC）
orca plugin test .

# 完整 300px/360px 浅色/深色 + 字号缩放（0.8/1.0/1.5）行为审计
AUDIT_SHOT_DIR=/tmp/ccloud-hub-audit-shots node scripts/headless/audit.mjs
# 仅运行核心行为快速审计
node scripts/headless/audit.mjs --quick

# 查看插件贡献与所需权限摘要
orca plugin inspect . --json

# 本地开发加载（首次加载需按 Orca 输出的 fingerprint 手动确认授权）
orca plugin dev load . --json
```

`scripts/headless/` 内含无依赖本地 mock 宿主（`server.mjs`）、规范快照（`snapshot-envelope.json`）与审计脚本（`audit.mjs`）；审计不写入仓库文件，截图默认输出到系统临时目录（可用 `AUDIT_SHOT_DIR` 覆盖），且不连接真实 CCloud。
