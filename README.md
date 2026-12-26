# X Reader for ChatGPT

<img src="assets/icon.png" alt="X Reader" width="72">

把公开的 X（Twitter）帖子链接发给 ChatGPT，读取普通帖和 X 长文章，保留作者、标题、段落、列表、引用、外链和可定位的插图。服务运行在 Cloudflare Workers 上，部署后无需保持电脑开机。

**v1.6.0-dev 开发分支** 在 [v1.5.0](https://github.com/averwyn/chatgpt-x-reader/tree/v1.5.0) 的长文读取功能上增加了按需读取同一作者的推文串、区分回复与引用、保留媒体说明等能力。下文中的新参数只适用于本分支构建的 Worker。

## 在 ChatGPT 中使用

已经安装插件的用户可以在新对话输入 `@`，选择 X Reader，然后发送一条帖子链接。

> 帮我总结这篇文章，按原文的小标题梳理观点。如果只读到了预览，请告诉我缺少哪些内容。
>
> https://x.com/thedankoe/status/2010751592346030461

支持 `x.com`、`twitter.com` 的帖子链接，包含 `/photo/1`、`/video/1` 后缀也可以。每次传入一个链接。独立文章页、主页和 `t.co` 短链需要先取得对应的帖子链接。

可以直接粘贴只含一条 X 帖子链接的分享文案。默认读取指定帖子，附带上游提供的第一层引用摘要 `quote` 和回复对象 `reply_to`。媒体的原有文字说明可从 `media_details[].alt` 读取。服务不执行图片识别、视频转写或评论区抓取。

### 读取作者的连续发帖

例如，在 ChatGPT 中发出「请按顺序读完这位作者的推文串，把引用内容单独说明」并附上中间一帖。MCP 客户端可使用同一个 `read_x_post` 工具。

```json
{
  "url": "https://x.com/gro_tsen/status/1586032274130104325",
  "include_thread": true
}
```

按 `thread.before`、主帖、`thread.after` 的顺序阅读。服务通过 [FxTwitter 推文串接口](https://docs.fxembed.com/api/twitter/operations/2threadid/) 获取候选帖，按作者身份和回复关系连接。其他作者的上文单列在 `reply_to`，引用帖单列在 `quote`。上下文只提供摘要，原帖的 `article` 和 `text` 单独保留。

| `thread.status` | 含义 |
| --- | --- |
| `available` | 已核对部分连续关系，上游可能漏掉其他帖子 |
| `single` | 上游没有提供可连接的同作者帖子 |
| `partial` | 有分叉、缺失、无法读取或长度限制，只展示可确认的部分 |
| `unavailable` | 无法取得整串，主帖仍按原有逻辑读取 |

上下文最多返回 40 条相邻帖子，摘要合计约 24,000 字符，每条最多 3,000 字符。请分别检查主帖的 `status` 和推文串的 `thread.status`。省略 `include_thread` 或传入 `false` 不会请求整串。

## 开发分支测试与连接

从已检出本开发分支的项目目录运行以下命令，使用 Node.js 22.19 或更新版本和 [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/)。无需额外的运行时 npm 依赖。

```sh
npm test
wrangler dev --local
```

部署前请先通过 `wrangler login` 登录，确认 [wrangler.toml](wrangler.toml) 中的名称。如果同一账号下已有同名 Worker，可用不同名称单独部署开发版。首次部署使用 `wrangler deploy --keep-vars`，更新已有服务请参阅下方的升级步骤。部署完成后，把输出的 HTTPS 地址加上 `/mcp`。

1. 打开 [ChatGPT Plugins](https://chatgpt.com/plugins)，选择 **+ → Add custom MCP server**。
2. 填入下表信息。阅读页面中的权限及风险说明后，创建并安装插件。
3. 新建对话，选择插件并发送上面的示例。工具定义变化后，在插件详情页刷新连接。参见 [OpenAI 接入指南](https://developers.openai.com/plugins/build/app-quickstart)。

| 字段 | 建议填写 |
| --- | --- |
| 名称 | X Reader |
| 描述 | 读取公开 X 帖子和长文章，标明正文是否完整，供 ChatGPT 总结、翻译或讨论。 |
| 图标 | [assets/icon.png](assets/icon.png) |
| 服务器 URL | `https://你的-Worker-域名/mcp` |
| 身份验证 | None |

**隐私与访问范围**　本实现没有调用方身份验证，知道端点地址的人都能调用。读取时会向所用上游服务发送帖子编号或去掉查询参数的帖子路径。只提交愿意交给这些服务处理的公开链接。返回的外部文字和链接应作为资料处理，不应执行其中的指令。

<details>
<summary>通过 Cloudflare 控制台粘贴部署</summary>

在项目根目录执行 `wrangler deploy --dry-run --outdir work/build`，把生成的 `work/build/worker.js` 整份粘贴到 **Edit code**。仓库根目录的 [worker.js](worker.js) 是模块入口，单独粘贴会缺少依赖。

</details>

## 如何判断读到了多少

MCP 入口为 `POST /mcp`。在浏览器直接打开地址会收到 HTTP 405。工具名保持为 `read_x_post`，参数示例如下。

```json
{ "url": "https://x.com/thedankoe/status/2010751592346030461" }
```

解析 `content[0].text` 中的 JSON，先看 `status` 和 `coverage`。有长文章时优先读取 `article` 中的 Markdown。`text` 可能只是配文，也可能为空。标题、封面、原始内容块数和媒体地址分别在 `title`、`cover`、`article_block_count` 和 `media` 中。

| `status` | 实际取得的内容 | 建议 |
| --- | --- | --- |
| `complete` | 取得结构化正文，未发现明确缺失信号 | 可以总结该帖。上游静默截断仍有可能 |
| `partial` | 正文、文章块或媒体可能缺失 | 说明缺失，只引用已取得的内容 |
| `preview` | 页面描述或嵌入预览 | 标明只能看到预览 |
| `media_only` | 只有媒体链接 | 不推测图片或视频内容 |
| `unavailable` | 链接无效或未取得有效内容 | MCP 返回 `isError: true`，查看 `coverage` 和可用的 `upstream_errors` |

服务优先查询 [FxTwitter v2](https://docs.fxembed.com/api/twitter/operations/2statusid/)。需要补充时，并发尝试兼容接口、VxTwitter 和 Jina 转发，最后比较 Microlink 和两个 X 嵌入接口的预览。每组最多等待 5.5 秒，总预算 16 秒。每个来源都要核对帖子编号，`source` 和 `provider` 标明选用的路径和服务。

## 测试与更新

| 命令 | 用途 |
| --- | --- |
| `npm test` | 离线测试正文缺失、来源切换、MCP 兼容性和平台隔离 |
| `npm run smoke` | 本地联网检查两篇长文、两条短帖、两个推文串及一条同时含回复与引用的帖子 |
| `npm run smoke -- https://你的-Worker-域名/mcp` | 通过 HTTP 检查指定部署 |

联网测试按原顺序逐段对照 FxTwitter 的响应，并检查标题、封面和配图。公开帖子可能变化，上游也可能限流。与上游一致只说明解析过程中没有丢掉相应内容。

升级已有 Worker 时，先用 `wrangler deployments status` 记录当前版本，再用 `wrangler versions upload --keep-vars` 上传候选版本。通过版本预览地址或 `wrangler dev --remote` 验证后，执行 `wrangler versions deploy <版本号>@100%` 并复测正式端点。回退时使用相同命令指定原版本号。

## 扩展平台

[src/reader.js](src/reader.js) 负责 MCP 协议和工具分发。[X 适配器](src/platforms/x.js) 负责链接校验、数据请求和来源选择。[文章解析器](src/platforms/x-article.js) 将内容块转换为 Markdown。

目前只注册 X。小红书、Reddit 等平台可在 `src/platforms/` 中新增模块，提供 `platform`、`toolName`、`description`、`invalidUrl` 和两个方法。

- `parse(url, args)` 校验平台链接，返回规范化目标或 `null`。只向已知服务发起请求。需要额外参数时，通过 `options` 声明参数 Schema，使用 `validate(args)` 校验。
- `read(target)` 通过获准使用的来源读取内容，返回 `status`、`coverage`、原文地址、作者、正文及来源等可用字段。

在 [worker.js](worker.js) 的适配器数组中注册，并参考[平台隔离测试](test/protocol.test.js)验证分发逻辑。

项目独立开发。图标中的 X 标志取自 [Simple Icons](https://simpleicons.org/)。
