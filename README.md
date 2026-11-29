# CesiumLoader 市场镜像

每天北京时间 10:00 至次日 01:00，每 3 小时同步上游 Forge 的普通模组、资源包目录及其全部已发布版本、封面、预览图、安装清单与贴纸信息。在当前镜像 1 GB 上限内保留这些内容，ZIP 保持原始字节并核对 SHA-256。GitHub Actions 同步成功且实际内容变化后提交 `public/`、`generated/`，EdgeOne Makers 通过 Git 集成自动部署；不提供网站页面。

## 本地运行

CI 与 EdgeOne 固定使用 Node.js **22.21.1**。项目只依赖 Node 内置模块，无需安装依赖：

```powershell
npm test
npm run build
npm run dev
```

新检出的仓库已经包含上次成功同步的快照；测试、构建与本地运行可以使用已有快照，不需要连接上游市场。需要更新到当前市场内容时执行 `npm run sync`。这些 npm 脚本只调用 Node，也可直接执行 `node scripts/sync.mjs`、`node scripts/build.mjs`、`node scripts/dev.mjs`。

同步会访问 `https://forge.hiynet.com` 及其声明的模组包来源。同步器只下载与校验，不加载 DLL。

`public/` 和 `generated/` 是可重新生成、需要提交 Git 的镜像数据；作者、来源、许可证与说明等原始元数据一并保留。后续同步优先校验并复用其中的 ZIP、分片、图片与安装清单。`.cache/forge-mirror/` 是忽略的本地缓存，Actions 仅保存其中的图片校验索引，不重复缓存整份镜像。构建复用当前预生成 API，校验现有快照并生成 EdgeOne 原生路由；快照、API 代码、Node 版本或节能开关变化时，才从本地快照重建 JSON，不会自动联网同步。

## Toys 接入

在 Toys 的系统设置中，将“市场地址”设置为部署后的 HTTPS 根地址，例如 `https://mirror.example.com`，不要附加 `/api` 或 `/api/mods`。此项目不需要修改“GitHub 下载镜像”设置。

先访问 `/api/health` 核对快照生成时间，再在 Toys 中刷新市场、选择版本并安装。

| 路径 | 行为 |
| --- | --- |
| `/`、`/api/health` | JSON 状态与快照信息 |
| `/api/mods` | 普通模组列表；支持 `lang/query/tag/origin/sort/page/pageSize` |
| `/api/mods/{id}` | 详情与所有镜像版本 |
| `/api/mods/{id}/download?version=...` | 下载镜像 ZIP；省略版本取最新版本 |
| `/api/mods/{id}/cover` | 跳转到同源封面 |
| `/api/resource-types` | 资源类型定义数组；供 Toys 初始化资源市场，保留安装动作、包限制和清单提示 |
| `/api/resources` | 资源包列表；另支持 `type/rating/hosted`，保留 `types` 类型定义；支持 `size` 从大到小排序 |
| `/api/resources/{id}` | 资源包详情、预览图、依赖与各版本安装清单地址 |
| `/api/resources/{id}/download?version=...` | 下载资源包 ZIP；省略版本取最新版本 |
| `/api/resources/{id}/cover` | 跳转到同源资源包封面 |
| `/api/resources/{id}/previews/{sha256}` | 跳转到同源预览图 |
| `/api/resources/{id}/versions/{version}/manifest` | 跳转到同源安装清单 JSON |
| `/api/downloads/{sha256}.zip` | 将大包分片流式还原成原始 ZIP，支持 GET、HEAD、Range 与 ETag |
| `/api/sync-report` | 当前文件体积、预算与因容量跳过的条目 |
| `/api/stickers` | 贴纸目录 |
| `/api/mod-stickers?modIds=...` | 同步时的贴纸计数快照，`reactedByMe` 始终为 `false` |
| `POST /api/mod-stickers/{id}/reactions` | 返回 `405`；镜像只读，不接受回应写入 |

保留 `zh-Hans`、`zh-Hant`、`en`、`ja` 四种语言。下载统计与贴纸计数是同步时的上游快照，不代表镜像站实时统计。未知 API 返回 JSON 404，不回退到 HTML。

资源市场通过 `/api/resource-types` 与 `/api/resources` 初始化；类型定义独立同步，保留安装动作、包限制和清单提示。协议参考 [上游 OpenAPI](https://forge.hiynet.com/openapi/v1.json)。

Toys 2.5.4 将轻度分级称为 `teen`，上游 API 使用 `suggestive`。镜像同时接受这两个查询值，返回给客户端的资源摘要和详情使用 `teen`，以正确显示 R15 标记；快照中保留上游原始分级。`general`、`mature` 分别精确筛选对应分级，未传 `rating` 时显示全部分级。资源默认更新排序与上游一致，精选条目优先；指定名称、下载量或体积排序时使用所选排序。

### Toys 的搜索与筛选是否联网

以下为 Toys 2.5.4 的请求与本地处理方式：

| 操作 | 处理位置 | 目录请求 |
| --- | --- | --- |
| 搜索 | 服务端按 `query` 查询 | 停止输入约 350 ms 后请求 `/api/mods` 或 `/api/resources` |
| 状态筛选：已安装、未安装、可更新、官方内置 | Toys 前端，依据本地安装状态过滤当前已加载页 | 不发送目录请求，也不重新请求贴纸计数 |
| 标签筛选 | 服务端按 `tag` 查询 | 重新请求目录第一页 |
| 修改排序 | 服务端按 `sort` 排序并分页 | 重新请求目录第一页 |
| 资源分级 | 服务端按 `rating` 查询 | 重新请求资源目录第一页 |

使用此镜像时，常用排序、标签、资源类型、分级及分页组合由 EdgeOne 原生路由直接返回预生成 JSON，不执行函数；自由搜索及未覆盖的参数组合由 API 函数读取镜像快照处理，不向上游市场发起实时查询。Toys 的目录请求使用宿主 `HttpClient`，没有用于替代这些查询的本地整库索引。状态筛选仅覆盖当前页的数据，不会扫描市场的其他分页；已有列表可在断网时继续切换状态。

资源类型定义由 Toys 在同一市场地址下缓存 5 分钟，资源列表仍按操作重新请求。普通模组目录返回后会另行请求当前页的贴纸计数；封面和贴纸图片有本地文件缓存。这些请求与筛选目录本身应分开计算。

市场贴纸图片并非 Toys 内置资源。Toys 首次使用时从当前市场的 `/stickers/...webp` 下载到本地文件缓存；已有同一路径的非空缓存时直接使用本地虚拟域名地址，不再请求图片服务器。打开贴纸目录仍会查询 `/api/stickers`，网络失败时可回退到缓存目录。镜像以图片 SHA 作为文件名，因此图片实际变化后会得到新路径，Toys 能下载新图片。

## 预生成 API 与节能模式

GitHub Actions 在 `node scripts/sync.mjs` 中同步并验证快照后，预生成常用列表、四语言详情、贴纸目录、列表配套贴纸计数、类型定义和健康检查。去重后的 JSON 位于 `public/_market-cache/{cached,no-store}/<sha256>.json`，按 API 缓存策略分目录；候选查询、实际选中的 `nativeRoutes`、文件索引与统计位于 `generated/static-api.json`，一起提交 Git。封面、ZIP、预览图和清单使用列表／详情中的静态地址；兼容旧客户端的跳转 API 由函数处理。

EdgeOne 的 `node scripts/build.mjs` 优先复用这些产物，仅作校验和路由装配；源快照、API／生成器代码、Node 版本或节能开关发生变化时，会离线重建。构建生成忽略的 `.edgeone/routes.json`，保留 CLI 的配置字段，依次执行 `filesystem` 静态文件查找、使用 `has`／`missing` 查询条件的缓存 API 重写和 `/api/*` 函数兜底；内容相同且仅一个查询条件不同的规则会合并。`edgeone.json` 同时配置原始 API 路径与缓存文件路径的响应头，常用列表维持 60 秒客户端缓存、300 秒共享缓存，健康检查等保留 `no-store`，避免把 API 按带哈希的静态文件缓存一年。原生路由能力参见 [构建输出规范](https://pages.edgeone.ai/zh/document/building-output-configuration)。

命中静态规则的响应带有 `x-market-cache: static`。搜索、未覆盖的语言／分页／参数组合、未知路由与写请求继续由函数处理；大 ZIP 下载仍由函数按原有方式拼接。配套贴纸计数也预生成，以免列表静态化后每次仍为计数调用函数。HTTP 方法、语言、类型、分级、排序、分页和标签均参与匹配；参数顺序不影响命中。

节能开关在 `src/settings.js`，默认**关闭**：

```js
export const ENERGY_SAVING = false;
```

需要启用时，只将 `false` 改成 `true`，下次 Actions 同步或构建部署生效。开启后不生成标签专用列表，已有标签 JSON 会从当前产物中清除；列表请求忽略 `query` 和 `tag`，直接返回未按搜索词／标签筛选的完整目录，仍按 `page/pageSize` 分页。排序、普通模组来源、资源类型和内容分级继续生效。静态命中与函数兜底采用同一开关，`/api/health` 的 `energySaving` 可确认当前模式。还原为 `false` 后，下次同步／构建恢复搜索与标签筛选。

预生成器自身限制为 8 MiB JSON、900 个文件、2048 个候选查询和 1 MiB 候选规则。项目另为原生输出设置 97 条缓存规则、56 KiB 规则内容与 64 KiB 总配置预算：优先固定接口、未筛标签的列表和配套贴纸计数，再按语言、列表条目数选择标签缓存，最后覆盖详情等请求。该预算在免费版部署中验证；更大的完整规则集可能显示部署成功但返回 404。未选中的候选查询、不常见参数和搜索继续使用函数，筛选结果保持完整；函数 JSON 响应带 `X-Market-Cache: function`，便于排查。JSON、路由清单与函数代码均计入最终 1 GB 校验；容量报告的 `staticBytes` 仍表示上游镜像文件，缓存大小另见构建日志、Actions 报告的 `staticApi` 和 `generated/static-api.json`。

## 容量与大文件

当前镜像上限为 **1,000,000,000 字节（十进制 1 GB）**。同步器为函数、预生成 API 和元数据预留 16 MiB，其余预算包含 ZIP／分片、封面、预览图、安装清单和贴纸。先按包大小筛选，再把实际附属资源计入预算，最后构建检查全部静态文件、路由元数据与函数源码总量。

超出预算时，先按全部版本 ZIP 合计大小，从大到小跳过资源包；仍然超限时，再从大到小跳过普通模组。跳过以整个条目为单位，包含其所有版本，四种语言的列表与详情同步隐藏；下一次同步会重新评估，容量允许即可恢复。`generated/sync-report.json` 和 `/api/health` 的 `syncReport` 记录跳过原因与大小。镜像下载接口不会将不存在的版本回退到上游下载。

每个静态文件最多 25,000,000 字节。超过此值的 ZIP 拆成 **20 MiB** 的 `.part` 文件，提交到 `public/chunks/`；完整大 ZIP 只保存在忽略的本地缓存中。下载 API 顺序读取同源分片，通过 Web Streams 输出原始 ZIP，支持跨分片断点续传，Toys 无需额外合并操作。同步时校验原包，构建时校验各分片及按顺序还原后的完整 SHA-256；任何缺片或截断均中止下载。

小 ZIP、图片与清单直接由静态服务提供，大 ZIP 的还原会调用 Edge Function；分片读取不访问上游。当前上限内的单包最多需要 47 个分片，低于 EdgeOne 单次函数 64 次 fetch 的限制。平台限制参见 [Edge Functions](https://pages.edgeone.ai/zh/document/edge-functions) 与 [Fetch](https://cloud.tencent.com/document/product/1552/81897)。

1 GB 仅限制当前镜像，不包含 Git 历史、GitHub Actions 缓存或 EdgeOne 历史部署。本项目不会自动删除这些历史数据。

## 本地清理

`.tmp/`、`.cache/` 和 `.edgeone/` 是可删除的临时目录、下载缓存和构建产物，删除后下次同步／构建会自动重建。`public/` 和 `generated/` 是提交 Git、用于部署的镜像数据，应保留；项目无需 `.env` 文件或依赖安装目录。

## GitHub Actions 定时同步

每次直接使用 Node 执行同步、API 预生成、测试和构建校验，省略无依赖安装。所有步骤成功后，机器人仅暂存 `public/`、`generated/`；实际内容有改动才创建 `chore: sync CesiumLoader market snapshot` 提交，并在 `git pull --rebase` 成功后推送到 `main`，不强制推送。同步、预生成、校验或变基冲突会令执行失败，不把不完整快照提交到远端。Actions 采用深度为 1 的浅克隆，变基仍会保留并发产生的远端提交。

仓库的 [public](https://github.com/Thisisseanxu/cesium-market-mirror/tree/main/public) 目录包含 ZIP 或其分片以及其他镜像文件，[generated](https://github.com/Thisisseanxu/cesium-market-mirror/tree/main/generated) 包含 API 快照与同步报告。工作流对这两个目录的单独推送设置了 `paths-ignore`，避免递归触发；同步提交不添加跳过 CI 的标记，以便 EdgeOne 接收 Git 更新并自动部署。

Actions 只上传 `.cache/forge-mirror/last-sync.json` 作为 `mirror-sync-report-<运行编号>` 报告 artifact，保留 7 天，包含本次检查时间、耗时、实际内容是否变化和请求／缓存命中统计。完整镜像保存在 Git 仓库，不受 artifact 到期影响。

计划为 UTC `0 2,5,8,11,14,17 * * *`，对应北京时间 **10:00、13:00、16:00、19:00、22:00、次日 01:00**；01:00 后不再安排定时同步，直到当天 10:00。每天仍为 6 次，每月约 180～186 次。代码推送和 Actions 页面 **Run workflow** 仍可单独触发同步。GitHub 的计划任务可能排队延迟，不保证准点触发；计划仅在默认分支运行，公开仓库长期无活动可能被 GitHub 自动停用。

Actions 使用仓库自带的 `GITHUB_TOKEN` 和 `contents: write` 权限提交，不需要配置额外的 GitHub Token 或任何 EdgeOne Secret。若开启分支保护，需允许机器人按仓库规则写入 `main`，否则推送会失败；工作流不会绕过保护或强制覆盖提交。

同步采用跨市场、跨语言共享的 8 并发队列，所有语言和版本仍完整读取与校验。ZIP 优先从已检出的 `public/` 复用；大包复用分片前，逐片校验并按顺序计算原 ZIP 的完整 SHA。资源安装清单按包 SHA 复用，带完整 SHA 的预览图校验后直接复用；缓存缺失或损坏时再下载并验证。

贴纸目录、计数与新增图片每次同步，已有贴纸图片每 24 小时以 ETag／Last-Modified 向上游重验证一次，同一路径的图片替换最多延迟约 24 小时加调度延迟。新增 URL、缓存丢失或损坏立即下载。无完整 SHA 的封面仍在每次同步时条件验证。Actions 仅缓存很小的 `images.json`（源 URL、SHA、ETag、Last-Modified、最近检查时间），不缓存原始 ZIP 或图片对象。

仅轮询时间变化时，保留 `generated/snapshot.js`、同步报告与 `/api/health` 中原有的 `generatedAt`，预生成 JSON 与查询清单也保持字节不变，避免无内容变化的提交与部署；此时间表示最近一次内容更新，最近一次成功检查时间见 Actions 报告。描述、目录、版本、图片、下载量或贴纸计数等实际内容变化仍会生成新快照。

GitHub Actions 的运行时间、缓存及 artifact 配额由 GitHub 单独计算，不包含在 Makers 免费额度内。ZIP 的版本变化会增加 Git 历史体积，需根据长期使用情况维护仓库。

## EdgeOne Makers Git 自动部署

创建名为 `cesium-market-mirror` 的 Git 项目，连接 `Thisisseanxu/cesium-market-mirror` 的 `main` 分支，开启生产环境的自动部署，根目录为仓库根目录，框架选择 Other，安装命令为 `node --version`（仅确认运行时，无需安装依赖），构建命令为 `node scripts/build.mjs`，输出目录为 `public`，Node.js 版本为 `22.21.1`。EdgeOne 构建使用仓库中的已校验快照，不会再次联网同步模组。根目录下的 `edge-functions/` 会与静态文件一起部署。

确认 GitHub 中 EdgeOne GitHub App 的仓库授权范围包含 `Thisisseanxu/cesium-market-mirror`。自动部署需要这项仓库授权；在 EdgeOne 关联仓库并开启自动部署后，也应核对 GitHub 侧的授权范围。仓库改名或重新创建项目时重新检查，确保后续代码与 Actions 同步提交都能触发部署。

项目不需要业务密钥或自定义运行时环境变量，无需配置 `NODE_ENV` 和 `NODE_VERSION`。Node.js 版本由项目设置与 `edgeone.json` 指定，GitHub Actions 则读取 `.node-version`。

GitHub 仓库变量 `FORGE_UPSTREAM` 仅控制定时同步的上游地址，省略时仍使用默认值 `https://forge.hiynet.com`。无需将其配置到 EdgeOne，也无需在 GitHub Actions 配置 EdgeOne API Token。
