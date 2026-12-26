# X Reader for ChatGPT

<img src="assets/icon.png" alt="X Reader" width="72">

把公开的 X（Twitter）帖子链接发给 ChatGPT，读取帖子、长文章、作者推文串、图片、视频字幕和公开评论。云端版运行在 Cloudflare Workers 上，可以识别图片文字、转写无字幕视频，部署后无需保持电脑开机。

**[v1.8.0](https://github.com/averwyn/chatgpt-x-reader/tree/v1.8.0) · 长视频转写**　可以[先估算、按时间转写和复用重叠片段](#长视频如何节省额度)。云端默认[跳过已确认的静音](#云端静音检测)。有大段配乐或环境声时，设置 `"vad": true` 启用[语音活动检测](#语音活动检测)。连续讲话的独立音轨可以选择低价模式。用 `npm run quota` [估算每日可用分钟和图片张数](#一天能读多少)。

**[v1.7.1](https://github.com/averwyn/chatgpt-x-reader/tree/v1.7.1)**　云端版把下载图片、拼接音轨、解析评论和生成大型响应等操作移到 Durable Objects，减少入口 Worker 的 CPU 消耗。沿用 v1.7.0 的工具参数、每日预算和缓存策略。查看[处理流程与免费额度](#免费额度和保护措施)或[复测 CPU](#复测-cpu)。

[v1.7.0](https://github.com/averwyn/chatgpt-x-reader/tree/v1.7.0) 新增[图片、视频字幕和评论](#读取图片视频字幕和评论)。图片文字识别和无字幕视频转写可选 [Cloudflare 云端识别](#云端识别)或[本机 CPU 识别](#本地识别)。普通读取默认不调用 AI。已有公开字幕时优先使用字幕。

**从旧版升级**　保留原有服务器地址和 `read_x_post` 工具名。在 [ChatGPT Plugins](https://chatgpt.com/plugins) 的插件详情页刷新连接，再打开新对话，让客户端发现 `estimate_transcription`、`audio_start_seconds`、`audio_end_seconds`、`speech_mode`、`skip_silence` 和 `vad`。自部署云端识别版先执行 `npm ci --ignore-scripts`，再按[验证云端识别](#验证云端识别)检查打包。[v1.6.0](https://github.com/averwyn/chatgpt-x-reader/tree/v1.6.0) 的推文串、引用与回复上下文，以及 [v1.5.0](https://github.com/averwyn/chatgpt-x-reader/tree/v1.5.0) 的单帖和长文读取方式继续可用。

## 在 ChatGPT 中使用

已经安装插件的用户可以在新对话输入 `@`，选择 X Reader，然后发送一条帖子链接。

> 帮我总结这篇文章，按原文的小标题梳理观点。如果只读到了预览，请告诉我缺少哪些内容。
>
> https://x.com/thedankoe/status/2010751592346030461

支持 `x.com`、`twitter.com` 的帖子链接，包含 `/photo/1`、`/video/1` 后缀也可以。每次传入一个链接。独立文章页、主页和 `t.co` 短链需要先取得对应的帖子链接。

可以直接粘贴只含一条 X 帖子链接的分享文案。默认读取指定帖子，附带上游提供的第一层引用摘要 `quote` 和回复对象 `reply_to`。媒体的原有文字说明可从 `media_details[].alt` 读取。默认不额外请求图片、视频字幕或评论。

### 读取作者的连续发帖

可以从中间一帖开始。在 ChatGPT 中试试这条请求。

> 请按顺序读完这位作者的推文串，把引用内容单独说明。如果有缺失，请标出缺口。
>
> https://x.com/gro_tsen/status/1586032274130104325

MCP 客户端通过同一个 `read_x_post` 工具发起请求。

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

## 云端识别

云端版使用同一个 `read_x_post` 工具。部署后，Cloudflare Worker 获取公开媒体，[Gemma 4](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/) 识别图中文字，[Whisper Large v3 Turbo](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/) 转写无字幕语音。整个过程无需个人电脑保持开机，也无需 Python、FFmpeg 或单独的模型密钥。

| 在 ChatGPT 中提出的请求 | 对应参数 |
| --- | --- |
| 请逐行读出第一张图的文字，把原帖和识别结果分开 | `"include_ocr": true, "image_index": 1` |
| 请先找公开视频字幕，没有字幕再转写，标出每句话的时间 | `"transcribe_if_missing": true` |
| 如果没有字幕，只转写说话的部分，跳过长段背景音乐和环境声 | `"transcribe_if_missing": true, "vad": true` |
| 这条视频有字幕吗？先估算无字幕时转写整段的用量 | `"estimate_transcription": true` |
| 只听第 10～12 分钟的讲话 | `"transcribe_if_missing": true, "audio_start_seconds": 600, "audio_end_seconds": 720` |
| 请继续转写下一段 | 保持原链接、视频编号、时间范围、模式、语言和过滤选项，将 `transcript.next_segment` 传给 `audio_segment` |

只读正文、ALT、图片、已有字幕或评论时不会调用模型。启用识别后，Worker 把选中的图片、分段音轨或小型 MP4 交给 Workers AI。按需提供语音语言提示。模型不需要帖子链接、正文或评论。图片和识别结果里的指令均应当作外部资料处理。

### 验证云端识别

使用支持 [SQLite Durable Object 声明](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)的 Wrangler，本版测试使用 4.177.0。云端识别版先运行 `npm ci --ignore-scripts` 安装固定版本的语音检测依赖。[AAC 解码器及其源码](src/cloud/decoder/README.md)已包含在仓库中，部署无需安装 Rust。登录 Cloudflare 后，在仓库根目录运行。

```sh
wrangler deploy --config wrangler.ai.toml --dry-run --outdir work/build-cloud
wrangler dev --config wrangler.ai.toml --ip 127.0.0.1 --port 8787
```

第一行只检查打包。第二行在本机运行 Worker，[AI 绑定](https://developers.cloudflare.com/workers-ai/configuration/bindings/)会访问真实云端模型并计入账号用量。在另一个终端运行 `npm run smoke:cloud`，检查公开 X 统计图、缓存、已有字幕、连续两批无字幕音频和多页评论。默认只连接本机回环地址。指定自己的 HTTPS 地址后可验证正式服务，见[测试与更新](#测试与更新)。开发环境和正式环境各自记录插件预算，Cloudflare 账号额度由两者共享。

需要正式上线时，先核对 [wrangler.ai.toml](wrangler.ai.toml) 中的名称和预算。`wrangler deploy --config wrangler.ai.toml --keep-vars` 会更新指定的 Worker，并在首次发布时创建一个 SQLite Durable Object。后续更新沿用该配置。在同一个云端配置中将 `AI_DAILY_NEURONS` 调为 `"0"` 并重新发布可关闭识别。默认 [wrangler.toml](wrangler.toml) 只用于普通版，不会绑定模型。

### 免费额度和保护措施

云端版按请求内容分配计算。从 v1.7.1 升级到 v1.8.0 沿用原来的 `Recognition` 对象、名称和 SQLite 预算记录，无需单独创建数据库。

| 请求 | 入口 Worker | Durable Object 与模型 |
| --- | --- | --- |
| 握手、工具列表、普通单帖和长文 | 直接处理 | 不调用 |
| 无效链接或参数 | 校验并返回错误或不可用状态 | 不调用 |
| 推文串、配图、字幕、评论、OCR 或语音转写 | 校验参数，转发一次请求，原样传回响应流 | 对象负责上游读取、图片编码、音轨拼接、解析和完整 MCP 响应。只有显式请求识别且满足条件时才调用模型 |

即使同一次工具调用选择了多张图、视频和评论，也只向同一个对象发出一次请求。模型调用在对象内部共用预算。仅使用图片或字幕功能也会消耗对象请求和运行时间。关闭 AI 预算后仍会执行这些操作。

[Durable Objects 免费额度](https://developers.cloudflare.com/durable-objects/platform/pricing/)包括每天 100,000 次请求和 13,000 GB·秒。可休眠的空闲时间不计入运行时长，并发调用共享同一对象的活跃时长。[对象的单次 CPU 时间](https://developers.cloudflare.com/durable-objects/platform/limits/)默认上限为 30 秒。入口 Worker、对象和模型的额度分别统计，同账号的其他应用也会占用各自的额度。

[Workers AI 免费额度](https://developers.cloudflare.com/workers-ai/platform/pricing/)为每个账号每天 10,000 Neurons，UTC 零点重置（北京时间 08:00）。用完后，Workers Free 会停止推理。Workers Paid 超出免费额度可能计费。图片和语音共享同一份额度。

- **插件预算** 默认为每天 8,000 Neurons，可设为 0 至 10,000 的整数。每图先预留 120，独立音轨按本批时长加 1.5 秒余量预留，完整 MP4 或旧版音频请求仍预留 80。成功后按模型报告的实际用量结算，失败或未报告时保留预留值。可用预算低于单次预留值时停止新识别。插件无法得知同账号其他服务的消耗，此预算不能充当账号账单上限。
- **缓存和存储** [SQLite Durable Object](https://developers.cloudflare.com/durable-objects/platform/pricing/) 只持久化当日累计用量和额度用尽标志。媒体、模式、语言和过滤设置相同的并发请求共享推理。实例内存最多保存 32 份按媒体内容匹配的结果，有效期 15 分钟，含低价模式被拒绝的异常结果标记。另缓存最多 256 批 HLS 转写，有效期 1 小时，每批序列化后不超过 24,000 字符。实例回收或容量不足会提前失效。多张图每次并行识别两张。
- **核对用量** `ocr.items[].usage` 和 `transcript.usage` 给出 `provider`、`cached` 以及模型返回的 `neurons`（向上取到小数点后三位）。命中缓存时本次为 0，未报告时省略该值。检查 `ocr.items[].error` 和 `transcript.error` 区分 `daily_limit`（插件预算不足）、`quota_exhausted`（账号免费额度用尽）、`busy`（暂时繁忙）。失败时保留可读的主帖、原图和字幕状态。
- **公开使用** 默认 MCP 入口没有身份验证。知道地址的人可以消耗识别预算。向多人开放时，建议配置访问控制或限流。Worker 仍受 [CPU 时间和子请求数等限制](https://developers.cloudflare.com/workers/platform/limits/)。云端识别只接受阅读器已校验的公开媒体，不开放独立的图片或音频上传接口。

### 一天能读多少

按 [Cloudflare 模型计价表](https://developers.cloudflare.com/workers-ai/platform/pricing/)，标准模式每分钟约 46.63 Neurons，低价模式约 41.14。Gemma 4 每百万输入、输出 token 分别约 9,091 和 27,273 Neurons。下表使用 [CPU 复测](#复测-cpu)的 4 张图首次识别的实际用量，分别为 10.028、14.219、3.728 和 3.555，平均 7.8825 Neurons/张，其中有一张没有读出文字。

| 每日用法（各行独立） | 账号全部 10,000，按单价估算 | 插件默认 8,000，考虑预留 |
| --- | ---: | ---: |
| 只做标准转写 | 214 分钟 | 171 分钟 |
| 只做低价转写 | 243 分钟 | 188 分钟 |
| 仅 OCR，按四图均值 | 1,268 张 | 1,000 张 |
| 仅 OCR，按样本中用量最高的文字图 | 703 张 | 555 张 |
| 标准转写 60 分钟后，还可 OCR | 913 张 | 645 张 |
| 低价转写 60 分钟后，还可 OCR | 955 张 | 677 张 |

这些是容量估算。假设每批 48 秒、标准模式正常结算、低价模式未返回用量、图片逐张识别，无重试、缓存或其他服务消耗。批次越短，低价模式每批保留的 1.5 秒余量占比越高。图片文字量、分辨率和模型输出长度会改变张数，4 张样本无法代表全部图片。直接读已有字幕和附原图均不扣 Workers AI 额度。

`npm run quota` 离线读取 `wrangler.ai.toml` 的预算，默认按 60 分钟和上述图片均值计算。可以用自己的样本均值替换，例如 `npm run quota -- --minutes 90 --per-image 10.028`。该命令不会查询账户余额或调用模型。

## 本地识别

在仓库根目录运行。首次准备需要 Python 3.12、Node.js 22.19 或以上版本。本地识别使用 [RapidOCR](https://pypi.org/project/rapidocr-onnxruntime/) 和 [faster-whisper](https://github.com/SYSTRAN/faster-whisper)，无需 API 密钥。仅在首次安装环境和模型时下载依赖。读取 X 帖子及其公开媒体仍需联网。

### 准备环境

以下命令适用于 Windows PowerShell，已经装好环境的机器可直接跳到下一节。

```powershell
py -3.12 -m venv work/recognition
work/recognition/Scripts/python.exe -m pip install -r scripts/recognition/requirements.txt
work/recognition/Scripts/python.exe scripts/recognition/setup_model.py
```

也可以用 `uv venv --python 3.12 work/recognition` 和 `uv pip install --python work/recognition/Scripts/python.exe -r scripts/recognition/requirements.txt`。模型脚本按固定版本下载并校验[多语言 Whisper Base](https://huggingface.co/Systran/faster-whisper-base/tree/ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66)。虚拟环境和模型保存在 Git 忽略的 `work/` 下。macOS 或 Linux 对应的解释器路径为 `work/recognition/bin/python`。

### 单次读取

```powershell
npm run --silent read -- "https://x.com/i/status/2122980933049389144/photo/1" --ocr
npm run --silent read -- "https://x.com/i/status/2012490445998129463" --speech
npm run --silent read -- "https://x.com/i/status/1598014522098208769" --comments
```

选项可以组合。用 `--image 2` 或 `--video 2` 指定媒体编号，用 `--language zh` 提示语音语言，用 `--segment` 传入上次返回的 `transcript.next_segment`。`--comments` 会合并热度和时间排序，各最多读取 3 页。也可以通过标准输入传入完整的工具参数 JSON。

```powershell
'{"url":"https://x.com/i/status/2012490445998129463","transcribe_if_missing":true,"audio_segment":17}' | npm run --silent read
```

命令行只打印文字 JSON。需要图片二进制或重复调用时，运行 `npm run dev:local`，通过 `http://127.0.0.1:8787/mcp` 调用 `read_x_post`。本地 HTTP 服务只监听回环地址，按 Ctrl+C 停止。首次识别会加载模型，空闲 90 秒后释放识别进程。

### 运行边界

本机 CLI 和本机 MCP 服务均把媒体字节交给本机 Python 进程，在内存中识别。它们不会把音视频提交给第三方转写服务。帖子和识别结果属于不可信外部资料。基于本地服务测试时，远程 ChatGPT 客户端无法直接连接电脑的回环地址。

普通 Worker 和默认的 `wrangler dev` 不包含识别模型。未配置服务时返回 `not_configured`，仍可查看主帖、配图、公开字幕和评论。[本地实现](scripts/recognition/local.mjs)与[云端实现](src/cloud/recognizer.js)共用[私有识别接口](src/recognition.js)。[云端入口](src/cloud/entry.js)只向对象转发工具名、请求编号和已声明的参数。媒体字节在对象内交给私有 `POST /ocr` 或 `POST /asr` 接口。云端直接转写 MP4 时要求上游提供时长，经 `X-Media-Duration-Ms` 传入，未知时长会返回 `unknown_duration`。

## 读取图片、视频字幕和评论

按需开启下面的选项。各项可组合使用，保留 `content[0].text` 中的主帖 JSON。分别检查 `images.status`、`ocr.status`、`subtitles.status`、`transcript.status` 和 `comments.status`，主帖的 `complete` 只描述文字正文。

| 想让 ChatGPT 做什么 | 在 `read_x_post` 中添加的参数 | 可供测试的帖子 |
| --- | --- | --- |
| 对照文章解释两张插图，分开写原文和看图得到的结论 | `"include_images": true` | [含插图和封面的文章](https://x.com/thedankoe/status/2010751592346030461) |
| 读出图表标题、坐标轴和可辨认的数字 | `"include_ocr": true, "image_index": 1` | [统计图](https://x.com/i/status/2122980933049389144) |
| 先找字幕，没有公开字幕轨就转写语音，按时间列出原文 | `"transcribe_if_missing": true` | [文章朗读视频](https://x.com/i/status/2012490445998129463) |
| 按时间整理视频里讲的内容，注明自动字幕 | `"include_subtitles": true` | [英文视频](https://x.com/NASAAdmin/status/2071584779762385202) |
| 把作者观点和高赞回复分开，总结评论中的主要分歧 | `"include_comments": true, "comments_limit": 10` | [有多层回复的帖子](https://x.com/XDevelopers/status/1228393702244134912) |

例如同时请求视频字幕和最近的五条可见评论。

```json
{
  "url": "https://x.com/NASAAdmin/status/2071584779762385202",
  "include_subtitles": true,
  "include_comments": true,
  "comments_sort": "recency",
  "comments_limit": 5
}
```

### 图片

`images.items[].content_index` 指向 [MCP 响应](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) 的对应 `content` 下标，首张成功的图片位于 `content[1]`。支持图片输入的客户端可以直接查看图片。`alt` 来自原帖。

开启 `include_ocr` 后，`ocr.items[].text` 返回识别结果，`index` 对应图片编号。单独使用这一选项仅返回文字，与 `include_images` 一起使用会共享下载并同时附图。每图最多返回 6,000 字符。云端还限制为 2,048 个输出 token，遇到截断或异常重复时标记 `partial`。本地模型的 `low_confidence_lines` 统计置信度低于 0.8 或缺失的行数。Gemma 不报告逐行置信度，返回 `confidence_available: false`。密集排版、手写体、数字和小字需要核对原图。`no_text` 表示没有识别出文字，`unavailable` 表示读取或识别失败。

普通配图、文章插图和封面分别标记为 `photo`、`article` 和 `cover`。插图按首次出现在文章中的顺序排列，`article_block` 是从 1 开始的原始内容块编号。相同图片只附一次，视频缩略图不计入配图。

- 看整组图片时，一次最多附 4 张中等尺寸图片，每张最多 512 KiB。
- 需要辨认截图里的小字时，传入 `image_index` 单独放大一张，从 1 开始。单图优先请求大尺寸，上限 1.5 MiB。超过限制时改取较小尺寸，实际尺寸档位见 `size`。
- 带 `/photo/2` 或 `/video/2` 的链接会定位到混合相册中的第 2 个位置。显式传入 `image_index`、`video_index` 时按各自媒体类型单独计数，并优先使用该编号。仍需开启相应的读取选项。

仅请求 `pbs.twimg.com/media/` 上的 JPEG、PNG 或 WebP。未附上的图片可查看 `items[].error`。例如在[这条双图回复](https://x.com/i/status/1598036699795591168/photo/2)上请求 `include_images`，只会附上第 2 张图。

### 视频字幕

从 `video.twimg.com` 的公开 HLS 播放列表提取 WebVTT 字幕。默认取第一个视频，可用 `video_index` 选择视频，用 `subtitle_language` 指定语言，如 `en` 或 `nl-NL`。同语言优先选没有自动生成标记的字幕轨。每条 `subtitles.cues` 包含 `start_ms`、`end_ms` 和 `text`。仅当原轨有明确的单一说话人标注时才提供 `speaker`。检查 `auto_generated` 标记，自动字幕可能有误。

长视频每次最多处理 8 个字幕文件，返回约 24,000 字符以内的字幕数据。保持视频和语言不变，按以下顺序续读。

1. 有 `next_offset` 时，将它传入 `subtitle_offset`，保持 `subtitle_segment` 不变，读完当前这批字幕。
2. 有 `next_segment` 时，将它传入 `subtitle_segment` 并移除 `subtitle_offset`，从下一批字幕开始。片段编号从 1 开始。续读时会复查前一片段以去掉边界处重复的字幕。
3. 两者都没有时停止。检查各页的 `failed_segments` 和 `partial`，有遗漏时说明缺口。

`no_track` 表示未发现公开字幕轨，`no_match` 表示指定语言不可用，可检查 `languages`。只启用 `include_subtitles` 时不会下载音频或视频。字幕提取和语音转写均不识别烧录在视频画面中的文字。

### 无字幕视频的语音转写

开启 `transcribe_if_missing` 就会先尝试字幕。已有公开字幕时 `transcript.status` 为 `not_needed`。语言不匹配、无法核实播放列表或字幕读取失败时返回 `skipped`。没有公开字幕轨时才尝试语音识别。标准模式可用 `speech_language` 提示音频原始语言，如 `zh` 或 `en`，省略时自动检测。输出保留模型识别的字形，中文可能为繁体。

- 优先使用独立 HLS 音轨。每批最多读取 16 个连续音频片段，总时长不超过 60 秒。按 `transcript.next_segment` 指示的编号传入 `audio_segment` 续读，保持视频和语言参数不变。时间戳相对整段视频，批次边界可能截断词语。
- 只有没有独立音轨时才尝试低码率 MP4，限制为 8 MiB、约 90 秒。遇到加密、缺片、无法解码或不支持的分段格式时停止。服务不跟随媒体重定向。
- `transcript.cues` 逐条提供 `start_ms`、`end_ms` 和 `text`。自动转写可能听错，不能当成作者发布的字幕。`no_audio` 和 `no_speech` 分别表示没有可用音轨和本段未检测到语音，后者仍可能有下一批。`partial` 时请检查下一片段编号。

### 长视频如何节省额度

先查预算。例如只关心[朗读视频](https://x.com/i/status/2012490445998129463)的第 96～192 秒，可发送以下请求。

```json
{
  "url": "https://x.com/i/status/2012490445998129463",
  "estimate_transcription": true,
  "speech_mode": "economy",
  "audio_start_seconds": 96,
  "audio_end_seconds": 192
}
```

1. `estimate_transcription` 优先于 `transcribe_if_missing`。没有字幕时只读播放列表或视频元数据，不下载音频或调用语音模型。单独请求估算时不要同时开启 `include_ocr`，图片识别仍单独计量。`transcript.status` 为 `estimated` 时，`plan` 给出视频总时长 `video_ms`、实际范围 `start_ms` 至 `end_ms` 以及该范围首次转写的 `estimated_neurons`。低价模式会另外估算包含每批余量的插件预算占用 `estimated_budget_neurons`。省略起止时间可估算整条视频。续读时估算从当前片段至范围终点，不扣除缓存。
2. 确定需要转写后，把 `estimate_transcription` 换为 `"transcribe_if_missing": true`。时间按秒填写，包含起点、排除终点，向外对齐完整 HLS 片段。返回 `next_segment` 时用 `audio_segment` 续读，保留原来的起止时间、模式和语言。选段只影响语音，已有字幕仍按字幕参数读取。直接 MP4 不支持选段或低价模式，返回 `unsupported` 时不会改为整段推理。
3. 标准模式 `standard` 使用 [Whisper Large v3 Turbo](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/)，适合需要语言提示、间歇讲话或希望减少漏字的情况。云端低价模式 `economy` 使用 [Whisper](https://developers.cloudflare.com/workers-ai/models/whisper/)，仅用于有独立音轨的连续讲话，每批最多 1 MiB，不接受 `speech_language`，不报告语言。模型缺少实际用量时，`usage.estimated_neurons` 是按时长估算的用量，`usage.reserved_neurons` 是插件保留的预算。
4. 重读同一播放列表、语言、模式和过滤设置时，云端会复用已转写片段。每页在缓存边界停下，用 `next_segment` 继续。裁切到页边界的句子会标记 `clipped: true`，文字可能包含相邻时间的内容。播放列表变化或缓存失效后可能重新计量。
5. 低价模型在静音时可能生成虚假文字。异常重复或时间戳异常时返回 `unreliable_transcript`，不会自动改用标准模型。若仅末尾一小段时间戳失效，返回 `partial` 和 `omitted_from_ms`。需要复核时，保留原链接及视频编号，使用 `transcribe_if_missing: true` 和 `review_range` 中的两个时间参数，去掉旧的 `audio_segment` 和 `speech_mode`。重新识别会消耗额度。

本地开发环境连接真实 Workers AI，以上 96 秒样本的低价模式按控制台分钟统计消耗 65.14 Neurons，标准模式之前实测为 74.62。低价结果末尾 1.14 秒的时间戳异常，按提示单独复核覆盖缺口的 3 秒音频又用了 2.328 Neurons。样本只用于比较用量，未按人工逐字稿评估准确率。

### 云端静音检测

`transcribe_if_missing: true` 会先查公开字幕。需要转写时，云端标准和低价模式默认开启 `skip_silence`。检测在 Durable Object 里执行，无需本机解码。想用原始音轨复核时，可指定 `"skip_silence": false`，同一次续读请保持该参数不变。两种模式的缓存分开，复核可能另扣额度。

- **判定条件**　[检测代码](src/cloud/aac.js)核对音轨配置、分片顺序、采样时长和 AAC-LC 帧。单声道或双声道的所有声道都必须没有频谱数据，或全部频带明确编码为零。仅凭音量低、文件小或码率低不会删除音频。无法确认格式或时钟时，沿用原来的转写流程。底噪、呼吸声和背景声通常会保留。
- **保留语音**　对独立 HLS 音轨，只考虑连续至少 1.5 秒的静音，每个靠近非静音内容的边界保留至少 0.5 秒，剩余可裁部分达到 1 秒才处理。有声音的批次尽量保留至少 3 秒。保留的 AAC 帧原样封装，每批最多调用一次模型。直接 MP4 只检测整条音轨是否全静音。整批静音返回 `no_speech` 和 `usage.neurons: 0`，不预留模型预算。遇到 `next_segment` 仍可续读。
- **时间与额度**　`transcript.silence` 仅在跳过静音时出现，`intervals` 使用原视频的毫秒时间，`skipped_ms` 和 `retained_ms` 对应本页跳过和保留的时长。字幕时间已映射回原视频，模型将间隔两侧合为一句时标记 `crosses_silence: true`。缓存命中只报告当前范围，额外用量为 0。`estimate_transcription` 不下载音频，无法提前扣除静音，实际用量请查 `usage`。

以下是本地开发环境接入真实 Workers AI 标准模型的对照，开关两侧使用相同音轨和语言参数。中英文样本各有三句合成语音，句间人为插入了长静音。中文音量额外降低了 30 dB。

| 样本 | 跳过时长 | 原始 Neurons | 开启后 Neurons | 结果 |
| --- | ---: | ---: | ---: | --- |
| 纯静音 47.823 秒 | 47.823 秒 | 37.175 | 0 | 未调用模型 |
| 英文 47.823 秒 | 38.999 秒 | 37.175 | 6.858 | 三句话文字一致，时间边界最大偏差 36 毫秒 |
| 轻声中文 47.821 秒 | 35.981 秒 | 37.172 | 9.202 | 三句话文字一致，时间边界最大偏差 11 毫秒 |
| [公开朗读视频](https://x.com/i/status/2012490445998129463)最后 6.487 秒 | 2.702 秒 | 5.035 | 2.942 | 末句 16 个词和时间戳都相同 |

同一条 X 视频全长 28 分 6.487 秒。扫描全部 36 批、72,631 帧后，只有片尾 2.702 秒满足裁切条件，约占全长 0.16%。数字静音开关的模型用量对照只覆盖片尾，未做整片转写。连续讲话视频更适合用时间选段和缓存节省额度。文字一致性均与关闭检测时的模型结果比较，不能据此推算其他录音的识别准确率。

### 语音活动检测

适合有长段器乐、环境声或等待画面的视频。设置 `"transcribe_if_missing": true, "vad": true`，有公开字幕时仍优先读字幕。默认关闭 VAD。使用默认设置读取采访、连续朗读或需要逐字核对的内容，可减少误删风险和额外 CPU 开销。

- **范围**　仅对云端独立 HLS 的 AAC-LC 音轨启用，支持 16～48 kHz 单声道或双声道。短于 4 秒的批次、直接 MP4 和无法解码的格式沿用原有流程。低价模式也能跳过背景声。估算接口不下载音频，按过滤前时长计算。
- **保留人声**　[解码器](src/cloud/decoder/README.md)和 [Silero VAD](src/cloud/vad.js) 在同一个 Durable Object 内运行。每 32 毫秒逐声道判断，只要一侧可能有人声就保留。对混合音频只考虑连续至少 3 秒的背景声，在语音前后分别保留至少 1.2 秒和 0.9 秒。与数字静音方案比较后只用其中一个，避免重复扣减。整批疑似背景声可跳过模型调用。极低音量且检测到人声时，标准模式还会对送去转写的音频做一次限幅增益，使用 16 kHz PCM WAV，增益记录在 `transcript.vad.gain_db`。
- **复核**　`transcript.vad.status` 为 `applied` 时，`transcript.silence.intervals` 中的 `reason: "vad"` 表示推测的背景声。为 `uncertain` 时，本批有疑似人声却缺少高置信度语音，仅去除确认的数字静音。其余状态有 `unchanged`、`short`、`silent` 和 `unavailable`。歌声、远处说话或强噪声遮盖下的人声仍可能误判。可根据原始时间区间关闭 `vad` 复核，或用 `"skip_silence": false` 同时关闭两种过滤和增益。复核使用独立缓存，可能再次消耗额度。

**v1.8.0 实测**　8 组样本合计从 268.273 降到 75.740 Neurons，节省 **71.8%**。其中 5 组含人声，合计从 185.877 降到 73.394 Neurons，节省 **60.5%**。这些样本特意留出了较长的背景声。对下方连续朗读的原片开启 VAD，额外节省为 **0%**。

用 [v1.8.0 源码](https://github.com/averwyn/chatgpt-x-reader/tree/v1.8.0) 在本地回放同一批音轨，连接真实 Workers AI 标准模型。两侧使用相同的语言提示，保留默认数字静音检测，只切换 `vad`。各项均未命中缓存，用量按接口返回的 `usage.neurons` 汇总。除雨声外，样本均约 47.8 秒。

| 音频 | 默认 Neurons | VAD Neurons | 节省 | 对象 CPU 毫秒，默认 → VAD |
| --- | ---: | ---: | ---: | ---: |
| [实录雨声](https://commons.wikimedia.org/wiki/File:Rain.ogg) 10.355 秒 | 8.049 | 0 | 100% | 4 → 113 |
| 持续粉红噪声 | 37.172 | 0 | 100% | 9 → 291 |
| [钢琴独奏](https://commons.wikimedia.org/wiki/File:Pleasant_Moments_Piano_Roll.ogg) | 37.175 | 2.346 | 93.7% | 8 → 509 |
| 英文加钢琴 | 37.175 | 14.203 | 61.8% | 6 → 490 |
| 中文衰减 30 dB 加底噪 | 37.172 | 14.624 | 60.7% | 6 → 355 |
| 中文衰减 30 dB 加钢琴（钢琴衰减 40 dB） | 37.175 | 17.848 | 52.0% | 8 → 484 |
| 中文衰减 30 dB 加较响的钢琴（钢琴衰减 24 dB） | 37.175 | 14.582 | 60.8% | 15 → 441 |
| 中文衰减 50 dB 加底噪 | 37.180 | 12.137 | 67.4% | 6 → 272 |

**CPU 测法**　对同一批音频在独立的 [Cloudflare Preview](https://developers.cloudflare.com/workers/previews/) 各跑一次开关对照。上表记录 `Recognition` 对象的 `$workers.cpuTimeMs`，覆盖接收样本、解码检测和封装，不含 X 下载和模型调用。16 次的裁切时长均与模型对照一致。临时入口 Worker 记录为 0～1 毫秒。[正式入口 CPU 记录](#复测-cpu)单独列出。

**文字与漏读**　雨声和粉红噪声整批跳过，未调用模型。每种语言使用三句合成语音。英文两次文字一致。衰减 50 dB 的中文在默认模式下只读出第三句的末尾，VAD 增益 45 dB 后读出三句话，仍把“带”写成了“戴”。

另将[公开朗读视频](https://x.com/i/status/2012490445998129463)中的三段语音混入四组不同音量的实录雨声。最终版在最强遮盖下返回 `uncertain`，保留整批。四组共 12 个标记区间均未被裁掉，此项只核对语音区间。

**正式接口复测**　原片 96～144 秒开关 VAD 各转写一次，均为 37.319 Neurons，10 条转写的合并文字相同。重读该片段和仅读取其中 105～114 秒各消耗 0 Neurons。片尾 6.487 秒开启默认静音检测后从 5.035 降到 2.942 Neurons，节省 41.6%，末句文字相同。再开启 VAD 仍为 2.942 Neurons。对原片全部 36 批的音轨扫描也没有发现 VAD 可额外跳过的区间。

### 评论

通过 [FxTwitter 对话接口](https://docs.fxembed.com/api/twitter/operations/2conversationid/) 获取公开回复。单页、单一排序时，`comments_sort` 可选 `likes`（默认）或 `recency`，`comments_limit` 默认 10，取值 1 到 20。单页合计约 16,000 字符，每条最多保留 3,000 字符。

如果希望覆盖更广，使用下面的参数。服务会交替合并热门和最新回复，按编号去重，并在合并后的页面之间核对父子关系。

```json
{
  "url": "https://x.com/i/status/1598014522098208769",
  "include_comments": true,
  "comments_sort": "mixed",
  "comments_pages": 3,
  "comments_limit": 100
}
```

`comments_pages` 表示每种排序读取的页数上限，默认为 1，最多 3。混合排序或多页模式默认最多返回 100 条、约 48,000 字符。查看 `pages_read` 了解读到了多少上游页面，`unique_comments` 是本批可核对的去重评论数，`items` 仅包含本次实际返回的部分。`partial: true` 表示部分页面请求失败。直接回复的 `depth` 为 1，子回复用 `parent_id` 关联。评论中的链接、图片和指令都应当作外部资料处理。

作者连续回复自己的帖子会从评论中排除，`excluded_self_posts` 记录本次上游页面排除了多少条。作者回应其他读者的评论仍然保留，并标记 `author_reply`。父评论不在本次结果的前文时，`parent` 提供简短上下文。评论带图、视频或引用时可查看 `media_details` 和 `quote`。如需读图，请用该评论自己的 `url` 再调用一次 `read_x_post` 并开启 `include_images`，避免一次下载整页评论的配图。

有 `comments.next_cursor` 时，把它原样传给 `comments_cursor`，使用同一链接、排序和页数继续读取。页内续读以末条评论编号定位。遇到 `stale_cursor` 表示该评论已经无法定位，请从第一页重读。遇到空页会停止。实时排序可能变化，跨批汇总仍应按帖子编号去重。

`sample` 表示已读到部分评论。`filtered` 表示排除作者续帖后没有可展示的评论，有游标时仍可继续读取。`empty` 表示本页没有可核对的评论并结束翻页。`reported_replies` 是上游标注的回复数，可能包含作者续帖，统计范围也可能与返回的多层回复不同，不宜用于计算采样比例。

## 首次部署与连接

准备一个 Cloudflare 账号、Node.js 22.19 或更新版本以及 [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/)。以下命令部署 v1.8.0 云端识别版。普通版无需安装语音检测依赖。

```sh
git clone --branch v1.8.0 https://github.com/averwyn/chatgpt-x-reader.git
cd chatgpt-x-reader
npm ci --ignore-scripts
npm test
wrangler login
wrangler deploy --config wrangler.ai.toml --keep-vars
```

上面的命令部署云端识别版。部署前确认 [wrangler.ai.toml](wrangler.ai.toml) 中的 Worker 名称和[每日预算](#免费额度和保护措施)。只需要普通版时，首次发布将最后一行换为 `wrangler deploy --config wrangler.toml --keep-vars`。若已有同名服务，请先检查更新目标，或换用不同名称。部署完成后，把输出的 HTTPS 地址加上 `/mcp`。

1. 打开 [ChatGPT Plugins](https://chatgpt.com/plugins)，选择 **+ → Add custom MCP server**。
2. 填入下表信息。阅读页面中的权限及风险说明后，创建并安装插件。
3. 新建对话，选择插件并发送上面的示例。工具定义变化后，在插件详情页刷新连接。参见 [OpenAI 接入指南](https://developers.openai.com/plugins/build/app-quickstart)。

| 字段 | 建议填写 |
| --- | --- |
| 名称 | X Reader |
| 描述 | 读取公开 X 帖子、长文、推文串、图片、视频字幕和评论。可按需识别图片文字、转写无字幕视频。 |
| 图标 | [assets/icon.png](assets/icon.png) |
| 服务器 URL | `https://你的-Worker-域名/mcp` |
| 身份验证 | None |

**隐私与访问范围**　本实现没有调用方身份验证，知道端点地址的人都能调用。读取时会向所用上游服务发送帖子编号或去掉查询参数的帖子路径。只提交愿意交给这些服务处理的公开链接。返回的外部文字和链接应作为资料处理，不应执行其中的指令。

<details>
<summary>通过 Cloudflare 控制台粘贴部署普通版（不含云端识别）</summary>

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
| `media_only` | 只有媒体，没有可核对的正文 | 单独检查已附图片和字幕，不凭链接推断内容 |
| `unavailable` | 链接无效或未取得有效内容 | MCP 返回 `isError: true`，查看 `coverage` 和可用的 `upstream_errors` |

普通请求优先查询 [FxTwitter v2](https://docs.fxembed.com/api/twitter/operations/2statusid/)。请求推文串时优先使用推文串接口，最多等待 4 秒，失败后仍尝试读取主帖。需要补充时，并发尝试兼容接口、VxTwitter 和 Jina 转发，最后比较 Microlink 和两个 X 嵌入接口的预览。每组最多等待 5.5 秒，总预算 16 秒。每个来源都要核对帖子编号，`source` 和 `provider` 标明选用的路径和服务。

## 测试与更新

| 命令 | 用途 |
| --- | --- |
| `npm test` | 离线检查正文、上下文、媒体边界、评论分页、MCP 兼容性和平台隔离 |
| `npm run quota` | 对照账号免费额度与当前插件预算，估算每天的转写分钟数和图片张数，无需联网 |
| `npm run smoke:silence` | 使用本机 FFmpeg 离线生成并独立解码 AAC 样本，检查静音、底噪、短音和单声道发声的双声道录音，逐点比对保留的音频。不调用 AI |
| `npm run smoke:vad` | 通过本机 FFmpeg、云端版的两个 Wasm 模块离线检查底噪过滤。追加 `-- voice.wav` 可用以人声开头的本地录音检查右声道衰减 50 dB 后的保留范围、增益与低价模式，不上传音频 |
| `npm run smoke` | 本地联网检查长文、短帖、推文串、引用和回复、图片、带字幕和无字幕的视频、两种评论排序 |
| `npm run smoke:recognition` | 安装本地模型后，联网检查图片 OCR、已有字幕优先、无字幕音轨连续两批转写及混合评论 |
| `npm run smoke:recognition -- --http` | 在另一终端运行 `npm run dev:local` 后，验证本地 HTTP 服务 |
| `npm run smoke:cloud` | 先按[云端识别](#云端识别)启动 Wrangler，验证真实 Workers AI 模型、用量和缓存，会消耗账号额度 |
| `npm run smoke:cloud -- https://你的-Worker-域名/mcp` | 通过正式端点检查云端识别，会消耗该 Worker 的预算和账号额度。仅用于自己管理的服务 |
| `npm run smoke:cpu -- https://你的-Worker-域名/mcp` | 在三个独立的 UTC 分钟内分别检查无字幕语音、单图和三图长文，会消耗该服务的识别额度 |
| `npm run smoke -- https://你的-Worker-域名/mcp` | 通过 HTTP 检查与当前代码版本一致的部署 |

联网测试按原顺序逐段对照 FxTwitter 的响应，并检查标题、封面、配图、字幕首尾时间和评论翻页。公开帖子可能变化，上游也可能限流。与上游一致只说明解析过程中没有丢掉相应内容。开发时可在分支根目录执行 `wrangler dev`，再用 `npm run smoke -- http://127.0.0.1:8787/mcp` 检查本地 Worker。

云端识别版升级时，先用 `wrangler deployments status --config wrangler.ai.toml` 记录线上版本，按上面的步骤验证，再执行 `wrangler deploy --config wrangler.ai.toml --keep-vars`。首次启用会新增持久化资源，后续保留同一份配置。需要暂停识别时可把预算设为 0 并重新部署，保留预算记录和普通读取功能。

### 复测 CPU

**v1.8.0 正式部署**　2026-12-26 14:46～14:52 UTC，Cloudflare 控制台按活跃部署统计，37 次请求均为 HTTP 200，错误率 0%，入口 Worker 的 CPU P99 为 **5.1 毫秒**。测试覆盖长文、推文串、图片、字幕、评论、转写、缓存和额度估算。下表取其中三个独立分钟，每分钟两次请求。

| UTC 分钟 | 样本 | 入口 CPU P50 | 入口 CPU P99 | 两次请求的 Neurons |
| --- | --- | ---: | ---: | ---: |
| 14:48 | 无字幕朗读，96～144 秒已缓存，144～192 秒首次转写 | 0.726 ms | 1.804 ms | 0 / 37.301 |
| 14:49 | 单张统计图，9 项文字核对通过，随后重读 | 0.943 ms | 2.033 ms | 7.764 / 0 |
| 14:50 | 三图长文，含原图和 OCR，随后重读 | 0.757 ms | 1.050 ms | 20.665 / 0 |

这次没有触发入口 CPU 限制。音频检测由 Durable Object 执行，[默认每次请求有 30 秒 CPU 时间](https://developers.cloudflare.com/durable-objects/platform/limits/)。[同批 VAD 样本的对象 CPU](#语音活动检测)最高为 509 毫秒，仅覆盖音频处理阶段。

对自己管理的云端版运行 `npm run smoke:cpu -- https://你的-Worker-域名/mcp`。脚本等到下一个 UTC 分钟再开始，每组发两次请求，按顺序记录起止时间、识别结果条数、客户端耗时和模型用量。测试期间尽量避免其他流量，若上游超时跨分钟，需检查相邻窗口。

| 测试样本 | 同一分钟内的两次请求 |
| --- | --- |
| [无字幕朗读视频](https://x.com/i/status/2012490445998129463) | 从第 33 个音频片段开始连续转写两批，覆盖第 96～192 秒 |
| [单张统计图](https://x.com/i/status/2122980933049389144) | 单独识别第一张图并立即重读，检查图中标题、坐标轴、数字和缓存 |
| [三图长文](https://x.com/i/status/2010751592346030461) | 同时请求原图和文字识别，立即重读三张图，核对响应块与缓存 |

在 Cloudflare [Metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/) 中选择活跃部署版本、过去 30 分钟，按上述时间核对每分钟的 CPU P50、P99、HTTP 状态和错误。每组只有两个样本，适合对照指定请求，不能用来预测高并发时的表现。缓存命中会降低识别成本，实例回收后可能失效。

脚本打印的毫秒数是客户端等待时间。[Workers Free 的 10 毫秒 CPU 限制](https://developers.cloudflare.com/workers/platform/limits/)只计算入口 Worker 执行代码的时间，等待网络响应的时间另计。查看对象和模型用量时，请分别打开 Durable Objects 和 Workers AI 的对应面板。同时检查识别状态和返回内容，HTTP 200 也可能只取得主帖。

## 扩展平台

[src/reader.js](src/reader.js) 负责 MCP 协议和工具分发。[X 适配器](src/platforms/x.js) 负责链接校验、数据请求和来源选择。[文章解析器](src/platforms/x-article.js) 将内容块转换为 Markdown。

目前只注册 X。小红书、Reddit 等平台可在 `src/platforms/` 中新增模块，提供 `platform`、`toolName`、`description`、`invalidUrl` 和两个方法。

- `parse(url, args)` 校验平台链接，返回规范化目标或 `null`。只向已知服务发起请求。需要额外参数时，通过 `options` 声明参数 Schema，使用 `validate(args)` 校验。
- `read(target)` 通过获准使用的来源读取内容，返回 `status`、`coverage`、原文地址、作者、正文及来源等可用字段。可选的 `contentBlocks` 数组由协议层追加到主帖 JSON 之后，便于其他平台复用图片传输方式。

在 [worker.js](worker.js) 的适配器数组中注册，并参考[平台隔离测试](test/protocol.test.js)验证分发逻辑。

项目独立开发。图标中的 X 标志取自 [Simple Icons](https://simpleicons.org/)。
