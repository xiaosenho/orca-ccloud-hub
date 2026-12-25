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
- **安全边界与最小权限**：
  - 仅声明 `workspace:read` 与 `storage:own` 两项最小 capabilities。
  - 显式 `path` 严格经 `realpath` 校验必须属于本地 `project.list` / `workspace.list`。
  - 所有外部跳转链接严格校验仅允许 `http:` / `https:` 协议，经 Orca 官方 `shell.openExternal`（用户手势触发）打开。

## 本地验证与试用

```bash
# 校验 manifest 与 host API
orca plugin validate . --json

# 渲染检查全部面板场景
orca plugin check . --json

# 运行单元测试与 Worker / Panel 集成测试
orca plugin test .

# 查看插件贡献与所需权限摘要
orca plugin inspect . --json

# 本地开发加载（首次加载需按 Orca 输出的 fingerprint 手动确认授权）
orca plugin dev load . --json
```
