# X Reader for ChatGPT

<img src="assets/icon.png" alt="X Reader" width="80">

把公开的 X（Twitter）帖子链接发给 ChatGPT，使用 `read_x_post` 读取作者和正文。插件通过 Cloudflare Workers 提供 MCP 服务，部署后无需保持个人电脑开机。

## 部署

1. 在 Cloudflare 的 Workers & Pages 创建一个 Worker，打开 **Edit code**。
2. 将 [worker.js](worker.js) 全文粘贴到入口文件，点击 **Deploy**。也可以在已配置 Wrangler 的环境中，从仓库根目录运行 `wrangler deploy`。
3. 复制部署得到的 HTTPS 地址，在末尾加上 `/mcp`。

## 添加到 ChatGPT

在可添加自定义 MCP 服务器的 ChatGPT 工作区，打开 **Plugins → + → Add custom MCP server**。

| 字段 | 填写内容 |
| --- | --- |
| 名称 | X Reader |
| 描述 | 读取公开 X 帖子的正文和作者信息，供 ChatGPT 总结、翻译或讨论。 |
| 图标 | [assets/icon.png](assets/icon.png) |
| 服务器 URL | 自己部署的 Worker HTTPS 地址，末尾加上 `/mcp` |
| 身份验证 | None |

创建并安装后，在新对话中选择 `@X Reader`，发送公开帖子链接。连接采用 MCP Streamable HTTP，直接用浏览器打开端点会返回 HTTP 405。详细步骤见 [OpenAI 接入说明](https://developers.openai.com/plugins/build/app-quickstart)。

## 读取范围

工具只接受包含帖子编号的 x.com 和 twitter.com 链接。Worker 依次尝试 FxTwitter、VxTwitter、Jina Reader、Microlink 和 X 嵌入接口，成功后停止。不同来源可能返回原文、页面描述或嵌入摘录，也可能附带媒体链接。上游限流、登录限制和长帖截断都会影响结果。页面描述的完整性需要单独核对。

本实现没有调用方身份验证。知道端点地址的人都可以调用，查询的公开帖子地址或编号会发送给相应上游服务。图标中的 X 标志取自 [Simple Icons](https://simpleicons.org/)。本项目为独立工具。
