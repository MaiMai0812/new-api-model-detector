# New API 模型广场 · 分组检测（油猴脚本）

在 New API / new-api 类中转站的「模型广场」页面（`/pricing`、`/models` 等），
给每个模型卡片的右上角加一个检测按钮：点开列出该模型可用的分组，选一个分组后
直接调用**游乐场接口** `POST /pg/chat/completions`，用当前登录账号给这个模型发一句
`hi`，把输出、报错和等待时间显示出来。

- 脚本文件：`new-api-group-detector.user.js`
- 版本：1.5.2
- 已验证站点：`https://apichat.budsin.dev/pricing`（BudsAI，新版 QuantumNous/new-api Web UI）、
  `https://api.203236.xyz/pricing`（汐API，v1.0.0-rc.52）
- 本地复刻站点端到端测试：`_probe/mock_server.py` + `_probe/test_mock.py` + `_probe/test_endpoint.py`

---

## 1. 安装

1. 浏览器装 Tampermonkey / Violentmonkey。
2. 打开 Tampermonkey 面板 →「添加新脚本」，把 `new-api-group-detector.user.js`
   全文粘贴进去保存；或者直接把文件拖进浏览器。
3. 打开任意站点的模型广场页（例如 `https://apichat.budsin.dev/pricing`），
   卡片右上角、复制按钮左侧就会出现检测图标（脉冲折线）。

`@match` 写的是 `*://*/*`，因为中转站域名各不相同。但脚本**只会在 New API 系站点
真正干活**（1.3.5 起）：其他网站既不会出现检测图标，也不会发出任何探测请求。

判定逻辑见脚本第 2.5 节，按顺序：

1. 页面上必须先出现「像模型广场」的东西——带 `复制模型名称` / `複製模型名稱` /
   `Copy model name` 文案的按钮，或（老版 UI）卡片里有 copy 图标且标题长得像模型名。
   **没有这个信号就什么都不做，连 `/api/status` 都不会请求。**
2. 有了信号才发一次 `GET /api/status`，命中任一条即认定是 New API 系：
   - 响应头带 `X-New-Api-Version`（new-api 在 `main.go` 里全站挂了 `middleware.Version()`）；
   - 返回 JSON 且含 `quota_per_unit` + `system_name` / `server_address` / `version`。
3. 都不命中时再看 `GET /api/pricing` 的结构（`data[].model_name` + `usable_group` /
   `group_ratio` / `supported_endpoint`）。
4. 仍不命中时，才看页面自身指纹（`<meta name="description" content="... New API ...">`、
   标题里的 New API、`newapi:` 开头的 localStorage 键）。

识别结果按域名缓存在 `localStorage['nad:site:v1']`：命中缓存 6 小时内不再请求
`/api/status`，未命中只缓存 30 分钟。

### 识别不准怎么办

- 脚本没在某个 New API 站点上出手：给 `CFG.forceHosts` 加上域名即可跳过识别，
  例如 `forceHosts: ['api.example.com']`（子域自动包含）。
- 想让脚本回到「任何站点都注入」的老行为：`CFG.onlyNewApi: false`。

---

## 2. 用法

1. 点卡片上的检测图标 → 浮层列出该模型当前账号可用的分组，右侧 `×1`/`×0.8`
   是该分组的倍率。
   - 浮层底部有「全部分组 / 仅模型分组」切换：模型广场的 `/api/pricing` 只会
     带出**一个** `enable_groups`（服务端已按当前账号过滤过），所以想看账号下
     其他分组就得切到「全部分组」，未在卡片上标注的分组会置灰——仍然可以点，
     只是服务端可能返回 `403` 或「无可用渠道」。
   - 每个模型上次检测用的分组会被记住，并在列表里标记「上次」。
2. 选分组 → 弹出检测面板，自动发一次请求。面板显示：
   - 状态：检测中 / 成功 / 失败 / 已取消
   - 实时计时，以及首字延迟（流式模式下）
   - 模型输出（含 `reasoning_content` 时单独一块推理区）
   - **原始响应**（默认折叠）：服务端 SSE 每一帧的 JSON 原文，用来看清「拼接/乱序/截断」
     到底发生在服务端还是显示层，旁边有「复制原文」按钮
   - 若输出里又出现了一遍开头（典型的两段硬接），输出框下方会给出橙色提示和
     「只保留最后一段」按钮，点一下只留正确的那段，原文仍在「原始响应」里
   - 报错：`[HTTP 状态 · 错误码] 消息`
   - tokens 用量、总耗时与 TPS（`输出 token ÷ 总耗时`；服务端没给 usage 时按字数估算，
     前面带 `~`，例如 `TPS ~42.3 t/s`）
3. 面板底部：指纹检测 / 非流式重试 / 重新检测 / 复制输出 / 关闭。`Esc` 关闭面板，
   指纹窗口开着时先关指纹窗口；点浮层外部关闭浮层。
   「非流式重试」用 `stream:false` 再请求一次，跳过流式拼接，直接拿服务端一次性给出的
   完整正文——流式结果看着别扭时用它对照，面板上会标出「非流式」。
   「指纹检测」见下一节。
4. 面板和指纹窗口都是**浮动窗**（1.5.0 起）：不铺半透明遮罩、不挡页面操作，
   边等结果边翻网页都行。拖动标题栏可以移动，拖右下角的小三角可以缩放，
   位置和大小按窗口各记一份存进 `localStorage['nad:win:v1']`，下次打开还在原处。
5. 检测完，卡片上的图标会短暂变绿（成功）或变红（失败），5 秒后恢复。

### 指纹检测（与 lm.ikale.io 同一套方法）

点面板底部的「指纹检测」，弹出的窗口里并排三个输出框，**打开时不会发任何请求**——要你点底
部的「开始取样」它才逐格去问。

窗口从上到下：

1. **三格输出框**：每一格是独立的一次请求，格子里显示这次模型的原话、解析到多少数字、
   `完成 / 数字不足 / 已截断 / 出错 / 已停止` 状态，以及这一格自己耗时。哪一格失败，点那
   一格里的按钮就只补这一格。
2. **设置项**（照抄原站）：流式输出、并行请求、宽松模式（够了就停 / 超了裁剪）、取样后自
   动验证、推理强度。1.5.0 起这五项排成**一行**（`flex-wrap: nowrap`，窗口太窄时这一行
   可以横向滚动，不会折成两行把输出框挤小）。1.5.1 起推理强度有 9 档：
   默认 / none / minimal / low / medium / high / xhigh / max / ultra（不同站点的上游可能只认
   前面几档，填了不认识的值由站点决定是否忽略）。
   **开关状态会被记住**：关掉窗口、甚至刷新页面，下次打开还是你上次关窗口时的样子
   （存在 `localStorage['nad:fp-opts:v1']`，跟模型、分组无关，是全站通用的一份）。
3. **排名**：直接就是「库内相近模型」排名条（1.5.2 起上面的结论块已删除）。第一名加粗、
   进度条绿色；你选的那个模型整行绿色并标「· 所选模型」。缺概率时那一列显示 `—`，
   表头会注明「只有 N/3 条有效样本，只排名不给概率」。
4. **底部按钮**：更新样本库 · 复制结果 · 关闭 · 验证 · 开始取样（Object 顺序与位置同截图）。

窗口右上角两个按钮：**–** 最小化成一行小方框（标题 + 「状态 · 已取 N/3 · 耗时 · tps」），
再点一次回到原来的位置和大小；**×** 关闭。检测面板同样有这两个按钮。

指纹窗口本身也是浮动窗：拖标题栏移动、拖右下角缩放、不挡页面点击，位置和大小记在
`localStorage['nad:win:v1']` 的 `fp` 键下（检测面板记在 `detect` 键下）。

取样时输出框下方那一行提示只放统计：**已获取 N 个 · 耗时 · tps**（1.5.1 起不再出现
「每格拿到回复就更新」「样本库已更新」这类说明文字，要提示的错误仍会显示）；
设置项和结论之间原本还有一段「概率是库内相对值…」的说明，1.5.1 已删除。

每一格自己的信息（1.5.2 起）：标题「样本 N」**右边直接跟拿到多少个数字**（例如「样本 1 218 个」，
鼠标停上去能看到「问 301 个、至少需要 166 个」），脚下那一行只放**这一格的耗时 · tps**，
右边是「重新取样 / 重试」按钮。原先脚下那行「问 301 个 · 需要 ≥166 · 解析 2351 个」已经拆掉。

原站设置面板里还有几项没有搬过来，原因是脚本跑在中转站的游乐场接口上、没有自己的
API Key 配置：

| 原站设置 | 这里 | 原因 |
| --- | --- | --- |
| 接口地址 / API Key / 模型 / 接口协议 / 服务等级 | 不需要 | 接口、模型都来自当前卡片和你选的分组，登录态用页面自己的 |
| 配置预设（导入导出） | 不需要 | 没有需要保存的连接配置 |
| 分词器探测 | 未实现 | 要在取样之外另发约 12 个请求，对中转站和额度都不友好；原站也默认关闭 |
| 图片模式 | 未实现 | 样本库是用文字提示词采集的，图片模式本来就会偏离 |

#### 取样方式照抄原站

- 每题要的数字个数不是固定的：从 **292–332** 里随机抽 3 个互不相同的目标数（原站就是这么
  做的），三格各问一个数。
- 提示词模板、语种（中/英/日/韩/法五种随机）、分隔符都取自原站公开的模板文件。
- 每条回复的「有效数字」判定照抄原站的解析器：**先按字母把文本切段，只保留 1–355，再取最
  长的那一段**（不是全篇所有数字）。所以模型在开头写「好的，下面是 300 个数字：」不会污染
  数据，「1, 2, 3 ... 355」里混进来的 400/999 会被丢掉。
- 一条回复至少要有 `max(80, ⌈目标数 × 0.55⌉)` 个有效数字才算「有效」。

#### 判定算法照抄原站

脚本内置的 `FP_ENGINE` 就是原站 `worker.js` 的算法（原样内嵌，不是简化版）：

1. 每个样本先算 4 类特征——355 桶频次直方图（sqrt 归一化）、分块 + mod 10 直方图、位置多
   项式矩（前/中/后段的重心与离散度）、差分与游程特征（相邻差、迈步大小、邻近对占比）。
2. 标准化后用 LDA 权重投影，与样本库里每个模型参考向量的**最近 7 个距离取平均**（欧氏），
   得到 `score`；三个子分数按 0.5 / 0.25 / 0.25 混合，再加 positional 分支 0.5/0.5 blend。
3. `probability` 用共享检测器里带的标定参数做 **ranking-temperature softmax**（当前库
   `τ ≈ 5.037`），这是原站「库内相对概率」的来源；不是简单 softmax。
4. 先做 **model_like 判断**：三条样本的自相关中位数、小步占比、邻近对占比都超出语言模型的
   经验范围时，判 `不像语言模型`（常见于程序生成、排序、打乱的数字），此时**不给排名**——
   这是原站的行为，不是脚本 bug。
5. 有效样本 1–2 条时走 `partial` 分支：只给候选排名、不给概率，窗口顶部标「部分样本排名」。

#### 样本库与「更新样本库」

样本库、共享检测器、分词器库都是原站 `https://lm.ikale.io/data/` 下的公开文件（带
`Access-Control-Allow-Origin: *`，浏览器里可以直接跨域取），首次下载约 6 MB：

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 分片清单（文件名带内容哈希，必须从清单读，不能猜） |
| `unified_bank.json` | 79 个模型的参考向量 + 标定参数 |
| `shared_detector.bin` | LDA 权重、参考矩阵、`tau`（分 2 片 zstd） |
| `tokenizer_bank.json` | 分词器痕迹库 |

- **目录结构**：清单在 `data/manifest.json`，它列出的 `.zst` 分片在 **`data/chunks/`** 下，
  不是和清单同级的根目录（1.4.1 修的就是这一点，1.4.0 拼出来的是
  `data/unified_bank.json.xxx.0.zst`，线上 404）。脚本先按 `chunks/` 找，只有那里 404 才退回
  根目录，方便你把文件平铺到自建目录里。
- 首次打开会下载并缓存进 **IndexedDB**（库名 `nad-fp-lib-v1`），之后直接用本地缓存，不再
  重复下载；换浏览器/清缓存会重下一次。
- 底部「更新样本库」= 强制重下（跨域缓存已经被仓库标记为 `immutable`，所以要绕过缓存重新
  取一遍）；原站更新了库、或你想确认本地库是不是最新时点它。
- 库的构建时间会显示在窗口顶部的 chip 上（如「样本库 79 个模型 · 构建于 2026-12-01」）。

想离线或自建：把 `CFG.fpDataBase` 改成你自己的目录地址即可（目录结构要与原站一致，
即清单放根、分片放 `chunks/`；或者全部平铺在根目录也行）。

#### 为什么有时候「和原站结果不一样」

复刻的是**方法**，不是同一份随机取样，所以：

- 每次问的目标数、每格用的提示词语种、模型这次写出的数字，都是随机的；同一条线路连测两
  次，概率本来就会有波动。
- 原站窗口里如果换了模型/接口地址，结果当然不同；脚本这边用的是当前卡片上的模型名 + 你选
  的分组。
- 中转站改写提示词、截断上下文、`max_tokens` 太小、温度被强随机化，都会让分布偏离——这时
  结论会明显偏低或判「不像语言模型」。
- 拿同一句话问一个渠道三次，若三次结果差很多，说明该渠道背后可能不止一个模型（或者在做
  负载均衡），这本身就是有用的信息。

验证：用原站公开的 79 个模型参考样本逐条回放，脚本的判定 **79/79 全部命中**（每条 top1 概
率 99.9%–100%），与原站 `worker.js` 的输出一致。

**这只是统计推断，不是确凿证据。**

---

## 3. 它到底发了什么请求

```http
POST /pg/chat/completions HTTP/1.1
Content-Type: application/json
Authorization: Bearer <dashboard access token>   ← 有就带，没有就靠 cookie
New-Api-User: <user id>                          ← 抓到就带（老版网关需要）

{"model":"<模型名>","group":"<分组>","messages":[{"role":"user","content":"hi"}],"stream":true}
```

- `/pg/chat/completions` 是 new-api 的游乐场路由，鉴权走 **dashboard 用户身份**，
  不需要 API Key。新版通过 `Authorization: Bearer <JWT>` 认人，这个 JWT 只活在
  前端内存里，由 axios 拦截器挂上去，所以脚本在 `document-start` 就钩住
  `fetch` 和 `XMLHttpRequest`，抓最近一次出现的 `Authorization`（以及 `New-Api-User`）。
- 抓不到、或者它过期了（401），脚本会调一次 `POST /api/user/auth/refresh`
  用 HttpOnly 的刷新 cookie 换新的 token，再重试一次。这条路径仅在有
  `new_api_has_session` cookie 时尝试，且 8 秒内只试一次，避免和页面自身的
  token 轮换打架。
- 老版本站点是 cookie 会话，同源 `fetch` 自动带 cookie，无需额外处理。
- 站点部署在子路径（如 `/newapi/pricing`）时会自动补前缀重试一次。

### 接口地址与 404 的两种来源

新版 new-api 里，`POST /pg/chat/completions` 的 **404 有两种完全不同的含义**，
脚本分别对待：

| 响应 | 含义 | 脚本行为 |
| --- | --- | --- |
| `404 {"error":{"message":"Invalid URL (POST /xxx)"}}` | 路由根本没注册（`controller.RelayNotFound`） | 认为接口地址不对，试一次老路径 `/api/playground/chat/completions` |
| `404 {"error":{"message":"当前请求可用的分组中未配置模型 xxx","code":"model_not_found"}}` | 路由在，但这分组下没配该模型的渠道（`service/channel_select.go`） | 保持当前路径，把它当业务错误展示 |
| `200 text/html` | 落到前端 SPA 兜底（未注册的非 `/api`、`/v1` 路径） | 同「路由不存在」 |
| `404` 且响应体为空 | 路由不存在 | 同「路由不存在」 |

只有「路由不存在」才会切换到老路径，**而且这个回退不跨检测记忆**——1.3.0 曾把
404 一律当成路由缺失并用一个全局游标永久记住回退结果，导致一次业务性 404 之后
所有检测都打到 `/api/playground/chat/completions`，在只有 `/pg` 的站点上恒定报
`404 Invalid URL (POST /api/playground/chat/completions)`。1.3.1 修掉了这个问题。

如果两条候选路径都不存在，脚本会直接给出结论（`ENDPOINT_NOT_FOUND`），而不是
把网关的 `Invalid URL` 原文抛给你。这种情况下可以把脚本顶部的
`CFG.pgEndpoint` 手动设成站点实际用的路径——打开站点的游乐场页面，在浏览器
Network 面板里看它 POST 的是哪个地址即可。

---

## 4. 参数

脚本顶部的 `CFG`：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `prompt` | `'hi'` | 发送的内容 |
| `timeoutMs` | `120000` | 单次检测超时 |
| `maxTokens` | `null` | 填数字则附带 `max_tokens` |
| `temperature` | `null` | 填数字则附带 `temperature` |
| `stream` | `true` | 流式；关掉就是整段返回，没有首字延迟 |
| `pricingTtl` / `groupsTtl` | `120000` / `60000` | 分组信息缓存时长 |
| `markResetMs` | `5000` | 卡片图标变色保留时长 |
| `rememberGroup` | `true` | 记住每个模型上次的分组 |
| `pgEndpoint` | `''` | 手动指定游乐场接口路径；留空则用 `/pg/chat/completions` |
| `splitThink` | `true` | 正文里夹带 `<think>…</think>`（网关开了「思考内容转正文」）时，把标记内的部分拆到「推理过程」 |
| `rawLimit` | `20000` | 面板里保留的原始响应字符数上限 |
| `onlyNewApi` | `true` | 只在识别为 New API 系站点时注入；`false` = 回到任何站点都注入 |
| `onlyPlazaPage` | `true` | 只在「模型广场」列表页工作；`false` = 详情页/其他页也注入 |
| `plazaPaths` | `['/pricing','/models','/model-market','/modelmarket','/model-list']` | 哪些路径算「模型广场」；匹配到但后面还带 `/xxx` 的是详情页，不算 |
| `forceHosts` | `[]` | 站点识别不准时强制启用，如 `['api.example.com']`（含子域） |
| `siteTtl` | `21600000` | 站点识别结果缓存时长（6 小时） |
| `fpProbes` | `3` | 指纹检测：并排几个输出框（每个框 = 一次独立请求）；原站是 3，改多了原站只按前 3 条算 |
| ~~`fpCount`~~ | — | 1.4.0 起已删除：目标数改为照原站从 292–332 随机抽 |
| `fpMaxTokens` | `8192` | 指纹检测：单条请求的 `max_tokens`（与原站一致；思考型模型会先花掉一部分） |
| `fpTimeoutMs` | `180000` | 指纹检测：单条请求的超时（写数字比普通对话慢） |
| `fpDataBase` | `''` | 指纹检测的样本库地址，留空 = `https://lm.ikale.io/data/`；可指向自建目录 |
| ~~`fpMinPerProbe`~~ | — | 1.4.0 起已删除：最低数字数改为照原站 `max(80, ⌈目标数×0.55⌉)` |
| ~~`fpMinTotal`~~ | — | 1.4.0 起已删除：原站按「每条是否达标」判定，不再设合计门槛 |
| ~~`fpBeta`~~ | — | 1.4.0 起已删除：`β`/`τ` 改用原站共享检测器里带的标定值 |
| `debug` | `false` | 打开后控制台打印注入/请求日志 |

---

## 5. 输出「两句话粘在一起」是怎么回事

面板里出现「半句开场 + 一段第一人称思考 + 完整答案」这种粘接（例如
`Hi! How canWe're asked to respond to "hi". ...Hi! How can I help you today?`），可能是五种来源，
面板上都能区分：

1. **服务端把两段生成接在了一起**（最常见）。上游渠道中途失败/超时后，new-api 会按
   `service.DecideRelayRetry` 换渠道再试，第二次的正文接在第一次已发出的正文后面，
   客户端收到的就是两段拼接。特征：输出里出现了一遍重复的开头，1.3.2 会在输出框下面
   给出提示；展开「原始响应」能看到帧与帧之间就是硬接的。
2. **上游把思考内容当正文发了回来**。模型把「先自问自答再给答案」的过程都写进了
   `content`（`We're asked to respond to "hi". User language is English. Need direct concise.`
   这类第一人称独白就是思考，不是给你的回复）。1.3.4 起脚本会认出这段是思考，
   并在提示里点名，不会再简单归因成「网关重试」；如果你在对同一模型点过
   「非流式重试」后仍然如此，就更说明是上游原样返回的，跟流式拼接无关。
3. **网关开了「思考内容转正文」**（`channel_settings.thinking_to_content`）。rc52 的
   `relay/channel/openai/relay-openai.go` 会把 `reasoning_content` 改写成
   `<think>\n…\n</think>\n` 塞进 `content`。1.3.2 起脚本按标记拆开：标记内进「推理过程」，
   标记外才是「模型输出」；标记被切在两个分片里也能识别（`tailPrefixLen` 留半截尾巴）。
4. **流里额外带了整段快照帧**（`choices[0].message.content` 而非 `delta.content`）。
   早期版本会把它当增量再追加一遍，造成重复；1.3.2 的 `mergeSnapshot` 只补缺口。
5. **分片之间直接粘连**（如 `"Hi! How can"` + `"import? What can I help you with?"`），
   拼成 `Hi! How canimport? ...`。正常的流式切词不会把两个长单词粘成一串，
   1.3.3 起会在输出框下方提示，并给出「非流式重试」——用 `stream:false` 再拿一次
   服务端一次性给出的完整正文，两边一对比就能确认是不是流式环节被拼坏了。

第 3、4 种脚本已处理，第 1、2、5 种只能由站点侧修——脚本能做的是如实展示 + 给出提示。
判断方法：展开「原始响应」，
- 帧里就是 `Hi! How can` 紧跟 `This is a simple greeting...` ⇒ 服务端发的，站点/上游的问题；
- 帧里是干净的 `<think>` 包裹或只有正常增量 ⇒ 显示层的问题，把该段原文发我即可。

同一个模型在站点自带的游乐场里发同样一句 `hi`（同分组），如果也是这个结果，
也能确认与脚本无关。

---

## 6. 常见报错

| 现象 | 原因 |
| --- | --- |
| `HTTP 401 · AUTH_UNAUTHORIZED` | 没登录，或登录态刚过期。登录后在页面里刷新一次（脚本需要重新捕获 token）。 |
| `HTTP 403 · ...GROUP_ACCESS_DENIED` | 该分组不在当前账号可用分组内，或分组下没有这个模型的渠道。 |
| `HTTP 500 · model_not_found`（正文「当前分组 X 下对于模型 Y 无可用渠道」） | 服务端没有为该分组的这个模型配置渠道。 |
| `HTTP 404 · model_not_found`（正文「当前请求可用的分组中未配置模型 X」） | 同上，rc.52 起这种「无渠道」也返回 404；脚本按业务错误展示，不会切接口。 |
| `HTTP 404 · ENDPOINT_NOT_FOUND` | 站点确实没有游乐场接口（`/pg` 与老路径都不可用）。可在游乐场页面看 Network 里真实的请求地址，填到 `CFG.pgEndpoint`。 |
| `请求超时` | 上游太慢或卡住，`CFG.timeoutMs` 后自动中断。 |
| 浮层提示「没有读取到可用分组」 | 未登录（`/api/pricing` 拿不到 `usable_group`），或该模型确实没有可用分组。 |

---

## 7. 图标被「详情」之类的控件压住

有些站的模型卡片会把「详情」按钮钉在卡片右上角（`position:absolute` + `top/right`），
或者把复制按钮本身写成绝对定位。旧版脚本的做法是「整份克隆复制按钮的 class」，
一旦那个 class 带定位属性，检测图标就会和「详情」落在同一个坐标上，被压在下面点不到。

1.3.6 改成不再克隆 class，只借视觉参数：

1. **不再抄 class**：`makeButton()` 用自己的一套 inline style（`inline-flex`、26px 见方、
   `border-radius:6px`、透明底、hover 时浅灰底），只从复制按钮借**尺寸 / 圆角 / 文字颜色**，
   复制按钮有边框时再借**边框**，让它跟旁边的按钮看着是一套。
2. **插入位置**：仍然插在复制按钮前面（同一行，视觉上就在它左侧）。
3. **自动让位**：插入 60ms 和 900ms 后各量一次位置，命中下面任一情况就把图标改成
   `position:absolute` 摆到卡片右上角、紧贴复制按钮左侧，并抬高 `z-index`：
   - `elementFromPoint(按钮中心)` 不是自己 → 被别的元素盖住了；
   - 与卡片里其它按钮矩形相交 → 和「详情」挤在一起了；
   - 超出卡片边界 → 被父容器 `overflow:hidden` 裁掉了。
   每次让位再多让开 6px、`z-index` 加 20，最多 4 次。
4. **复制按钮本身是定位元素时**（`absolute` / `fixed`），一插进文字流就会离得很远，
   这时直接按卡片坐标把它摆到复制按钮左侧（实测间距 8px 左右）。

如果某个站还是被挡住，把 `CFG.debug` 设成 `true`，控制台会打出每次注入与让位的位置，
把这行日志发我即可。

---

## 8. 验证记录

本地复刻站（`_probe/mock_server.py`，13 张同构卡片 + 三只接口 + 各种错误分支）
用 Playwright（Edge）跑 `_probe/test_mock.py`：

- 注入：13 张卡片 / 13 个按钮，`card-header` 子节点顺序 `[图标, 标题, DETECT, 复制按钮]`，检测按钮就在复制按钮左侧。
- 未登录：面板显示 401 文案与登录提示。
- 已登录：正常流式（0.36s，首字 0.02s，内容正确）、推理模型多出推理区、
  500 展示原始响应、403 展示分组提示、慢响应 4.36s 首字 4.01s。
- 1.3.2 专项（think 拆分 / 快照去重 / 拼接提示）：
  - `mock-think`（正文带 `<think>` 且标记被切成 `"<thi"` + `"nk>…"`）→ 推理区
    「先想一下：打个招呼就好。」、输出「你好！有什么可以帮你的？」，标记无残留。
  - `mock-snapshot`（delta 之后追加整段 `message.content` 快照）→ 输出
    「你好！我在的，有事尽管说。」，没有重复。
  - `mock-concat`（复刻用户截图的两段硬接）→ 原样展示 + 输出框下方给出拼接提示，
    点「只保留最后一段」后正文变成 `Hi! How can I help you today?`，原文仍在「原始响应」里。
  - 「原始响应」区在成功与失败时都能展开，内容为服务端 SSE 每帧原文。
- 1.3.3 专项（分片粘连检测 + 非流式对照，`_probe/test_seam_ui.py`）：
  - `mock-seam` 流式返回 `"Hi! How can"` + `"import? What can I help you with?"` 两个
    无空格粘连的分片 → 输出框下方提示「有两个分片直接粘在了一起（…Hi! How can | import?
    What can I…）」，同时自动展开「原始响应」。
  - 点「非流式重试」后用 `stream:false` 再请求一次，正文变成完整的
    `Hi! How can I help you today?`，粘接提示消失，顶部多出「非流式」标记。
- 1.3.4 专项二（正文混进思考，`_probe/test_leak_ui.py`）：
  - `mock-leak` 复刻用户第三张截图（`Hi! How canWe're asked to respond to "hi". … Just greet
    and offer help.Hi! How can I help you today?`）→ 提示里点明「中间那段读起来像模型自己的
    思考过程」，而不是笼统归因于网关重试。
  - 点「非流式重试」后服务端整段 body 仍是这个样子 → 提示追加「这次是非流式一次性返回的，
    说明服务端返回的正文本身就是这个样子，不是脚本拼接的问题」。
- 1.3.6 专项（遮挡 / 让位，`_probe/test_overlap_scenarios.py`）：用真站 CSS + 真站卡片结构复刻三种
  「压住图标」的写法，每张卡片检查「按钮存在 / 中心点命中自己 / 与相邻按钮矩形不相交 / 在复制按钮左侧」：

| 场景 | 卡片写法 | 实测（3 张卡片全部通过） |
| --- | --- | --- |
| S1 | 「详情」绝对定位钉在卡片右上角，压在图标自然位置上 | 图标仍在复制按钮左侧（间距 8px），未被遮挡 |
| S2 | 复制按钮自己就是 `absolute; top-2; right-10` | 按卡片坐标摆到复制按钮左侧（间距 8px），`data-nad-placed="corner"` |
| S3 | 卡片头部 `overflow:hidden` + 宽度吃紧 | 图标未越界，与复制按钮相邻（间距 8px） |

- 1.3.6 复刻站几何（`_probe/mock_workbench.py` + `test_workbench_geometry.py`，用真站
  `index.06f33d4dab.css` 与真站卡片 DOM）：6 张卡片 × 3 种视口（1440 / 1100 / 900 宽）
  → 图标 28×28、`leftOfCopy=true`、`topIsSelf=true`（中心点命中自己，没被「详情」盖住）、
  `gapToCopy=8`、`gapToDetails=6`、`crossesDetails=false`、`inCard=true`、无异常。

> 真站 `www.dahanxingbang.com/pricing` 需要登录才渲染卡片（`/api/status` 返回
> `X-New-Api-Version: orbit-home-20261127`，`system_name="大汉 API"`），因此本轮用复刻站验证，
> 对真实站只发了 1 次 HTML 与 1 次 `/api/status` 探测，没有批量访问。

- 「全部分组」切换列出 `default/svip/vip`，未启用组置灰；再点同一按钮可收起浮层。
- 深色主题 `data-theme="dark"` 生效；分页新插入的卡片自动注入；无 JS 异常。

- 站点识别专项（`_probe/test_site_guard.py` / `test_site_guard_real.py`，验证 1.3.5 的「只在新 API 站点显示」）：

| 场景 | 页面 | 期望 | 实测 |
| --- | --- | --- | --- |
| A 真 New API | mock 站 `/pricing`（`/api/status` 带 `X-New-Api-Version`） | 13 张卡片 13 个按钮，只发 1 次 `/api/status` | 13 / 13，status 1 次、pricing 0 次 |
| A' 刷新 | 同上 | 走缓存，不再探测 | 13 个按钮，status 0 次 |
| B 普通站点 | shadcn 卡片 + `复制代码` 按钮，接口 404 | 0 按钮、0 UI、0 请求 | 0 / 0 / 0 请求 |
| C 普通站点（接口像） | 模型样标题 + copy 图标；`/api/status` 是无特征 JSON | 0 按钮、0 UI | 0 / 0，仅 2 次探测请求 |
| D 伪装广场 | 卡片连「复制模型名称」都照抄，但后端不是 new-api | 0 按钮、0 UI（探测后判定不是） | 0 / 0 |

B/C 场景连探测请求都不发，是因为页面上没有「复制模型名称」这类按钮；
D 场景发了 `/api/status` 与 `/api/pricing` 各一次，判定失败后不再注入，
并把结论缓存 30 分钟。

真实无关站点（各访问 1 次，不点击）：

| 站点 | 检测按钮 | UI 宿主 | `/api/status`·`/api/pricing` 请求 | 异常 |
| --- | --- | --- | --- | --- |
| `example.com` | 0 | 0 | 0 | 无 |
| `ui.shadcn.com/docs/components/card` | 0 | 0 | 0 | 无 |

真实 New API 站点（`apichat.budsin.dev/pricing`，只验证注入与浮层，不发 `/pg` 请求）：
20 张卡片 / 20 个按钮、顺序 `[图标, 标题, DETECT, 复制按钮]`、浮层可开可关。

接口回退专项（`_probe/test_endpoint.py`，验证 1.3.1 的 404 修复）：

- 业务性 404（`model_not_found`）只打 `/pg/chat/completions` 一次就收手，
  紧接着换一个模型检测仍然成功 —— 说明错误路径没有被记忆下来。
- 路由真不存在时：先打 `/pg`，再一次 `/api/playground`，随后给出
  `ENDPOINT_NOT_FOUND` 结论，不再暴露网关的 `Invalid URL` 原文。
- `200 text/html` 的 SPA 兜底同样识别为「接口不存在」。

真实站点（`_probe/test_inject_lite.py`，只验证注入与浮层，不发 `/pg` 请求）：
20 张卡片 / 20 个按钮 / 顺序正确 / 浮层列出 `default ×1` / 点击切换开关正常 / 无异常。

### 1.3.7 专项（TPS / 指纹检测 / 详情页与抽屉里的图标）

| 场景 | 脚本 | 期望 | 实测 |
| --- | --- | --- | --- |
| 检测面板 meta | `_probe/test_mock.py` | 总耗时右侧多一个 TPS | `tokens：输入 8 / 输出 12 / 合计 20 · 总耗时 0.36s · TPS 33.6 t/s` |
| 指纹检测弹窗 | `_probe/test_fp_ui.py` | 三格取样 → 概率榜单 | 状态「完成」、三格全绿、首名 32.1% 且带「所选模型」标记 |
| 列表页「详情」抽屉 | `_probe/probe_sheet.py` + `ab_drawer_zindex.py` | 点抽屉里的检测图标能弹出浮层且在最上层 | v1.3.6：`top=DIV.mt-1 flex flex-wrap`（被盖住，看起来像没反应）；v1.3.7：`top=[HOST]` |
| 抽屉全链路 | `_probe/probe_drawer_e2e.py` | 图标 → 分组 → 检测成功 | `onTop=true`、`state=成功`、`content=你好！有什么可以帮你的？` |
| 详情页（`/pricing/模型名/`） | `_probe/probe_detail_e2e.py` | 名称右侧图标可点、浮层列出全部分组 | 注入 1 个、`groups=['default','vip']`、点击后面板 `state=成功` |

抽屉那条的根因：`#nad-ui-host` 的 `all:initial` 会把 `z-index` 重置成 `auto`，
站点自己的抽屉是 `z-index:50`，会把整个 Shadow DOM 层压在下面——浮层其实已经画出来了，
只是看不见也点不到。1.3.7 给宿主显式加上 `z-index:2147483000`。

真实站点完整链路（`_probe/test_inject.py`，未登录状态发出 1 次匿名请求）：
`POST /pg/chat/completions` → `401 AUTH_UNAUTHORIZED`，面板正确渲染该报错——
说明请求格式与接口路径都对，缺的只是登录态。

### 1.3.8 专项（指纹检测被 max_tokens 截断）

现象：指纹检测全部模型都报「有效数字不足：只解析到 81 个（至少要 120 个）」。

原因有两层：

1. 提示词要求一次写 218 个整数，而 `max_tokens` 只有 1600；思考型模型先把一部分预算
   花在推理内容上，正文写到 81 个左右就被截断（`finish_reason=length`）。
   81 个数字的信息量太小——用官方参考样本回放，单条 80 个的 top1 只有 0.35，
   而 218 个能到 0.73。
2. 旧代码只要第一条样本不够量就整体失败，且不看你已经拿到了多少。

1.3.8 的做法（1.3.9 起改为手动取样，见下一节，这里的「自动补采」已去掉）：

- 默认 `fpCount` 120、`fpMaxTokens` 4096，先按这个量问；
- 每次采样后看**实际**写出多少：若明显少于要求，就把下一次的问法压到
  「实际写出量」附近（不再是死板的减半），避免反复被截断；
- 拿到 20 个以上就算这次采样有效，**部分有效也照常计入**；几次的数字
  **合并成一份直方图**再比对（抽样模拟显示合并与「各自算再平均」结果几乎相同，
  合并更省事、方差更小）；
- 面板的采样明细会写出每次「问了多少 / 拿到多少 / finish_reason」，
  被截断的那次带「被截断」标记，鼠标悬停还能看到原因。

| 场景 | 脚本 | 期望 | 实测 |
| --- | --- | --- | --- |
| 单次被截断到 81 个 | `_probe/test_fp_trunc.py` | 自动压小问法，最终出结果 | 81（截断）→ 76 → 114（截断）→ 共 238 个，状态「完成」；只有 238 个样本时排名波动较大，多次运行 top1 命中率约 2/3 |
| 正常输出 | `_probe/test_fp_ui.py` | 三格取样 → 概率榜单 | 各 120 个、共 360 个、`top1=所选模型`（32.1% / 26.1%，两次运行）、`errs=[]` |
| 样本量对准确率的影响 | `_probe/sim_score.js` | 总量越大越准 | 96×3=288 个 → 0.88；160×5=800 个 → 0.95；被封顶 81 个 → 0.63 |

### 1.3.9 专项（指纹检测：三格输出框 + 手动开始 / 单格重试）

用户反馈：指纹检测失败率高（`kimi-k3.1-pro` 连打 6 次，前 5 次全是 HTTP 524，唯一成功
那次只有 160 个数字，仍被判「总量不足」整体失败），而且希望像 lm.ikale.io 那样把每次
输出分框展示、由用户自己点「开始取样」和「重试」。

1.3.9 的改动：

- **打开窗口不发任何请求**：三个输出框并排，初始都是「待取样」；点底部「开始取样」才逐格
  顺序跑（不并发，避免一次打太多请求）。取样中按钮变「停止」。
- **每格独立展示**：格子标题「样本 N」+ 状态胶囊（待取样 / 取样中… / 已完成 / 数字不足 /
  出错 / 已停止）+ 模型这次的原话 + 「N 个数字 · 耗时 · 被截断」+ 自己的「重试」按钮。
  失败格里的按钮点下去**只补这一格**，已成功的格子不动。
- **不再自动补采**：一次点击 = 一次请求，删掉了 `fpRetries` / `fpMaxRequests` /
  `fpRetryOnShort` 三个自动重试参数（省额度，也不容易被站点当成异常访问）。
- **524 / 504 / 超时单独归类**：显示「网关超时（HTTP 524）：上游太久没返回，多半是模型
  思考时间过长」。（1.3.9 曾在这里附带「点重试会改问 60 个」的自动压小，1.4.0 起按原站的做
  法改回固定目标数，见下一节，故 1.4.0 不再压小。）
- **不再整体判失败**：只要有 ≥1 格拿到数字就出排名；总量低于 `fpMinTotal` 只提示「样本越少
  排名越容易偏」。状态用「完成 / 部分完成 / 失败 / 无结果」区分。
- **单条超时独立**：新增 `fpTimeoutMs`（默认 180s），指纹请求不再受主面板 120s 限制。
- **修掉一个连带 bug**：`endpointMissing()` 原来把任何 `text/html` 响应都当成「站点没有
  游乐场接口」，而 Cloudflare 的 524/502 错误页也是 HTML —— 于是一次 524 之后，后面所有
  采样都报「该站点没有游乐场接口」。现在只有 `404` 或 `200 + HTML` 才算路由缺失。
- **`fpCount` 160 → 120**：三格合计 360 个，比原来 3×160 更不容易被截断，也更接近
  官方参考的准确率拐点。

| 场景 | 脚本 | 期望 | 实测 |
| --- | --- | --- | --- |
| 打开窗口 | `_probe/test_fp_boxes.py` | 0 请求、三格「待取样」 | `calls_before_start=0`、`state=待开始`、`total=0 / 3`、按钮「开始取样」 |
| 第 1 格返回 524 | 同上 | 该格报网关超时，其余格照常完成，仍出结果 | `state=部分完成`、`total=2 / 3`、第 1 格「网关超时（HTTP 524）…；点重试会改问 60 个」、`verdict` 已出（共 150 个数字） |
| 点第 1 格「重试」 | 同上 | 只补这一格 | 第 1 格 120 个 → `3 / 3`、`state=完成`、共 270 个、`top1=所选模型 39.3%`；整轮请求数 4（1 次主面板 + 3 次取样） |
| 每格被截断到 81 个 | `_probe/test_fp_trunc.py` | 自动压小下一格问法，仍出结果 | 81（截断）→ 76 → 114（截断），共 238 个，`top1=所选模型 35.9%` |
| 正常输出 | `_probe/test_fp_ui.py` | 三格全绿 | 各 120 个、共 360 个、`top1=所选模型 32.1%`、`errs=[]` |
| 取样中途点「停止」 | `_probe/test_fp_stop.py` | 立刻中断，正在跑的那格标「已停止」，已完成的保留 | `state=已停止（有部分结果）`、第 3 格「已停止」、请求数停在 3 |
| 窄窗口（900px） | 同上 | 三格仍并排、不溢出 | 每格 215px、对话框 700px、无横向滚动 |



### 1.4.0 专项（指纹检测：取样方式与判定算法对齐 lm.ikale.io）

用户反馈：指纹检测的结果和原站不一致，希望「把原网站的测量准则和方法原样复刻过来」，
并在三个输出框下方补上原站的设置项、在「复制结果」左侧加「更新样本库」。

做法不是「调参对齐」，而是把原站的实现搬过来：

- 反编译原站 `worker.js`（9.3 KB，指纹算法自包含）→ 原样内嵌为 `FP_ENGINE`；
- 从原站 `data/` 取 `unified_bank.json`（79 个模型）、`shared_detector.bin`（LDA 权重 +
  参考矩阵 + 标定 `tau`）、`tokenizer_bank.json`，脚本运行时跨域下载并缓存进 IndexedDB；
- 提示词模板、五种语种、`292–332` 随机目标数、数字解析器（按字母切段取最长段）全部照抄；
- 因此原来的 `fpCount` / `fpMinPerProbe` / `fpMinTotal` / `fpBeta` 四个「简化参数」全部删除，
  也不再内嵌 78 模型的 355 桶旧库。

| 场景 | 脚本 | 期望 | 实测 |
| --- | --- | --- | --- |
| 引擎一致性（离线） | `_probe/_test_fp_engine.js` | 官方参考样本能判回原模型 | 79 / 79 命中；`fpParseNumbers` 与原站逐例一致；`tau=5.037`、`bank.built_at == detector.bank_built_at` |
| 端到端（回放官方样本） | `_probe/test_fp_ikale.py` | 三格跑完给出原模型 | `state=完成`、`3 / 3`、`top1=deepseek-v4.1-flash 100.0%`、`same=1`、`calls_before_start=0`、`errs=[]` |
| 窗口布局 | 同上 | 三格在上、设置项在下、五按钮 | `nad-fp-opts` 在 `boxes` 之后；底部顺序「更新样本库 / 复制结果 / 关闭 / 验证 / 开始取样」；`更新样本库` 在 `复制结果` 左侧 96px |
| 删掉的说明文字 | 同上 | 页面里不再出现 | `deleted_sentence_absent=true` |
| 更新样本库 | 同上 | 重新拉 manifest + 三个分片 | 命中 `manifest.json`、`chunks/unified_bank.json.*.zst`、`chunks/shared_detector.bin.*.0.zst`、`.1.zst` |
| 单格 524 后重试 | `_probe/test_fp_boxes.py` | 该格报 524，点重试只补这一格 | 第 1 格「网关超时（HTTP 524）…」，重试后 `3 / 3`、`top1=所选模型 100.0%`，整轮 4 次请求 |
| 采样被截断 | `_probe/test_fp_trunc.py` | 每格标「已截断」，整体判「样本不足」 | 三格各 81 个 → `state=样本不足`、`0 / 3`、未生成排名（与原站 `unscorable` 分支一致） |
| 自动验证 | `_probe/test_fp_ui.py` | 有效样本不足 3 条时标「待验证」 | `total=2 / 3`、`state=待验证`、不自动出结论 |

### 1.4.1 专项（「更新样本库」报 404）

1.4.0 点「更新样本库」会报
`下载失败（HTTP 404）：https://lm.ikale.io/data/unified_bank.json.01a9ee62f4e55e53.0.zst`。

原因是分片目录：原站页面里写的是 `let n='./data/'`，清单取 `${n}manifest.json`，而分片取
**`${n}chunks/${文件名}`** —— 也就是 `data/chunks/unified_bank.json.01a9ee62f4e55e53.0.zst`，
1.4.0 少拼了这一层。实测路径对照（各 1 次请求）：

| 地址 | 结果 |
| --- | --- |
| `data/manifest.json` | 200，列出 5 个分片 |
| `data/unified_bank.json.01a9ee62f4e55e53.0.zst` | 404 |
| `data/chunks/unified_bank.json.01a9ee62f4e55e53.0.zst` | 200，772232 字节，`access-control-allow-origin: *` |
| `data/chunks/shared_detector.bin.8b06bb6660ce2625.0.zst` / `.1.zst` | 200，4194304 / 1034696 字节 |
| `data/parts/…`、`data/shards/…` | 404（原站没有这两种布局） |

改法：`fpFetchPart()` 先取 `base + chunks/ + 分片名`，只有 404 才退回 `base + 分片名`
（方便自建目录把文件平铺）；另外 `fpFetchBin()` 把「200 但 content-type 是 text/html」也当成
路径不存在 —— 有些 CDN 对不存在的路径返回首页而不是 404。两条路径都没有时，报错里会同时列出
两个地址，方便对着目录结构排查。

| 场景 | `_probe/test_fp_lib_paths.py` 模拟 | 期望 | 实测 |
| --- | --- | --- | --- |
| A 正常 | 分片在 `chunks/` | 加载成功，且不回退 | `样本库 79 个模型 · 构建于 2026-12-01`，只命中 `chunks/` 四条 |
| B 自建 | 分片平铺在根目录 | `chunks/` 404 后回退成功 | 同上；命中序列 `chunks/…` → 根目录 `…` |
| C CDN 兜底 | `chunks/` 一律 200 + HTML | 不把 HTML 当文件，回退成功 | 同上 |
| D 都缺失 | 两处都 404 | 报错并列出两个路径 | `…/data/chunks/…zst；也不在：…/data/…zst` |
| 真实跨域 | `_probe/test_lib_cors_live.py`（第三方 origin） | `chunks/` 可取、旧路径 404 | 200 / 772232B、200 / 4194304B、200 / 1034696B；旧路径 404 |

真实站点验证：`_probe/test_fp_ikale.py` 的分片路由已改成严格模式（根目录分片一律 404），
端到端仍为 `state=完成`、`3 / 3`、`top1=deepseek-v4.1-flash 100.0%`、`errs=[]`；
`test_fp_boxes.py`（三格 + 单格重试）同样通过。

回归：`test_mock.py`（14 卡 14 按钮、`A_left_of_copy=true`、`errs=[]`）、
`test_site_guard.py`（A 13/13、B/C/D 0 按钮 0 UI）、`test_endpoint.py`、`test_seam_ui.py`、
`test_concat_ui.py`、`test_leak_ui.py`、`test_overlap_scenarios.py` 全部通过。

`api.203236.xyz`（rc.52，`_probe/test_203236.py`）：20 张卡片 / 20 个按钮，浮层
列出 `LLMAPI ×0.5`，未登录时 `POST /pg/chat/completions` → `401`，
面板显示登录提示 —— 修复后不再出现指向 `/api/playground/chat/completions` 的 404。

> `_probe/` 里还有从站点抓的 bundle（约 5.8MB）、rc.52 源码与渲染后的 DOM 快照，
> 只用于核对 New API 的前后端实现，可随时删除。

### 1.5.0 专项（设置项一行 / 只在广场页 / 浮动窗 / 设置记忆）

`_probe/test_v150.py` 在本地复刻站上一次跑完 18 项检查，全部通过：

| 检查 | 期望 | 实测 |
| --- | --- | --- |
| `scope_playground_0` | `/playground` 不注入按钮、不建 UI | 0 按钮，0 个浮层 |
| `scope_detail_0` | `/pricing/<模型>/` 详情页不注入 | 0 按钮 |
| `scope_console_0` | `/console/setting` 不注入 | 0 按钮 |
| `scope_pricing_1` | `/pricing` 列表页正常注入 | 1 个按钮 |
| `opts_single_row` | 五项设置项同一行、`flex-wrap: nowrap` | y 坐标 399/399/399/399/397（差 2px，含下拉框基线），x 递增 681→1032，未溢出 |
| `float_mode` | 浮动窗无遮罩、不吃页面点击 | `pointer-events: none`、`background: transparent` |
| `click_through_page` | 点窗口外页面元素仍然生效 | 背景按钮计数 0→1，`elementFromPoint` 命中 `BUTTON#bg` |
| `drag_moved` / `drag_saved` | 拖标题栏移动并写入 localStorage | 位置偏移，`nad:win:v1.fp` 有 `left/top` |
| `resize_grew` / `resize_saved` | 拖右下手柄改变宽高并写入 | 宽高变大，`nad:win:v1.fp` 有 `width/height` |
| `change_applied` | 改设置项立刻落到 `nad:fp-opts:v1` | `stream=false, parallel=true, effort=high` |
| `reopen_kept` | 关窗重开沿用上次状态 | 与关窗前一致 |
| `reload_kept` | 刷新页面后仍然沿用 | 与关窗前一致 |
| `no_errors` | 无 pageerror | `errs=[]` |

`plazaPaths` 的匹配规则：路径里含 `/pricing` 且其后为空或 `/` 才算广场页，所以
`/pricing` ✅、`/pricing/DeepSeek-V4.1-Flash/` ❌（详情页）。站点停用后 `sweep()` 会顺手
`removeInjected()` 并关掉已打开的面板，避免软路由跳走后还留着图标。

检测面板也单独验证了一遍（`_probe/test_v150b.py`，8 项全过）：

| 检查 | 期望 | 实测 |
| --- | --- | --- |
| `float_mode` | 面板同样是浮动窗 | `pointer-events: none`、背景 `transparent` |
| `grip` / `drag_moved` | 有缩放手柄、标题栏可拖动 | 手柄存在；左移 300px、下移 140px |
| `click_through` | 点面板外的页面元素照样生效 | 背景按钮计数 1 |
| `saved_kind_detect` | 位置写进 `nad:win:v1.detect` | 有 `left/top/width/height` |
| `reopen_same_place` | 刷新后重新打开回到原位 | 与关窗前误差 ≤ 2px |
| `esc_closed` | `Esc` 关掉面板 | 浮层数 0 |
| `no_errors` | 无 pageerror | `errs=[]` |

两个窗各自记位置（`fp` / `detect` 两个键），互不影响；指纹窗和检测面板可以同时开着，
所以能看到「面板在右、指纹窗在左」这种叠放。

回归：`test_mock.py`（14 卡 14 按钮、`A_left_of_copy=true`、12 个模型结果、
`B_toggle` 0→1、`errs=[]`）与 `test_site_guard.py`、`test_endpoint.py`、`test_seam_ui.py`、
`test_concat_ui.py`、`test_leak_ui.py`、`test_overlap_scenarios.py`、`test_workbench_geometry.py`
均通过。

### 1.5.1 专项（最小化 / 提示只留统计 / 去掉中间提示块 / 更多推理强度）

`_probe/test_v151.py` 在本地复刻站上跑完，脚本 `@version 1.5.1`：

| 检查 | 期望 | 实测 |
| --- | --- | --- |
| `min_btn_before_x` | 标题栏顺序为 标题 → 最小化 → 关闭 | `["nad-title","nad-min","nad-x"]` |
| `minimized.h` | 点最小化后收成一行小方框 | 高度 640×560 → **283×72**，`data-min="1"`，`position: fixed` |
| `minimized.body_visible` | 窗口正文/底栏全部收起 | `false`（`.nad-fp-body` 与 `.nad-foot` 都 `display:none`） |
| `minimized.mini_text` | 小方框里显示进度 | 「待开始 · 已取 0/3」 |
| `min_done.mini_text` | 取样结束后的进度仍在方框里 | 「完成 · 已取 3/3 · 0.02s」 |
| `hint_text` | 提示行只有数量 / 时间 / tps | 「已获取 707 个 · 0.02s」 |
| `hint_has_chatter` | 不再有「每格拿到回复就更新」这类长句 | `false` |
| `note_present` | 设置项与相似度表之间那块提示已删除 | `false`（`.nad-fp-note` 已从 HTML/CSS 移除） |
| `opts_single_row` | 五项设置项同一行 | y 差 ≤ 4px（下拉框基线差），`flex-wrap: nowrap` |
| `effort_options` | 推理强度选项变多 | 默认 / none / minimal / low / medium / high / xhigh / max / ultra 共 9 项 |
| `detect_open` | 检测面板标题栏同样有最小化 | `["nad-title","nad-min","nad-x"]`，`has_min=true` |
| `detect_min` | 检测面板也能收成一行 | 214×72，`body_visible=false`，小字「成功 · 2.54s · 3.2 t/s」 |
| `errs` | 无 pageerror | `[]` |

两点实现细节：

- 最小化用 `data-min="1"` + CSS 收起 `.nad-*-body` / `.nad-foot` / `.nad-chips` / 缩放手柄，
  再放开内联宽高（内联优先级高于 CSS，不手动改回 `auto` 就缩不成一行）；展开时按
  `nad:win:v1` 里存的位置复原。
- tps 低于 200ms 的响应不显示（本地 mock 几十毫秒就会算出几万 t/s，没有参考意义）；
  指纹窗的提示行在取样过程中每 200ms 刷新一次，数字从「已获取 0 个」开始涨。

### 1.5.3 专项（Semi Design 站点兼容 / tps 改按首字计时）

`_probe/test_v153.py` 用本地 mock 复刻 Semi Design 版模型广场跑完，脚本 `@version 1.5.3`：

| 检查 | 期望 | 实测 |
| --- | --- | --- |
| `semi_injected_model1/2` | 两张真模型卡都插上检测按钮 | `true` |
| `semi_natural_language_skipped` | 顶部「全部供应商」封面卡（无模型名标题）不插 | 卡片名 `全部供应商`，`injected=false` |
| `injected_total_is_2` | 不重复插、不漏插 | 全页 `[data-nad-detect]` 恰好 2 个 |
| `detect_left_of_copy` | 检测图标在复制按钮左侧 | 检测 `x=1014,w=26` vs 复制 `x=1050`（1014+26 ≤ 1050） |
| `detect_same_row` | 与复制按钮同一行同一高度 | 两者都是 `y=36,h=24` |
| `detect_same_parent_as_copy` | 插进复制按钮所在的 flex 行 | `flex items-center space-x-2 ml-3` |
| `popover_groups` | 点开能列出该模型分组 | `['default ×1','GPT ×0.8']` |
| `fp_three_boxes` / `panel_ok` / `panel_content` | 面板与指纹窗结构不变 | 三格、状态「成功」、正文正常 |
| `tps_excludes_wait` | tps 分母不含等首字时间 | `12.6 t/s`（整段口径只有 `5.26 t/s`，约 **2.4×**） |
| `tps_title_mentions_first_token` | 悬停能看到拆分 | 「总耗时 3.80s（首字 2.21s，输出 1.58s） · t/s 按首字到输出完毕计」 |
| `no_page_errors` | 无 pageerror | `[]` |

两处改动的要点：

- **Semi Design 皮肤**：这套前端的复制按钮只有 `svg.lucide-copy`，**既没有 `aria-label` 也没有 `title`、没有文字**，
  所以原来「找带『复制模型名称』文案的按钮」这条路整站失效（`site.why='no-candidate'`，脚本连探测请求都不发）。
  现在多一条按结构的识别：`[class~="semi-card"]` 卡片里有 `h3` 标题、且标题能过模型名启发式（不是「Getting started」
  这类自然语言），卡里还有 copy 图标按钮，就认定为模型卡；注入点仍是「复制按钮左边」，只是靠 `svg.lucide-copy`
  反查那个 `button.semi-button`。顶部那些没有模型名的封面卡天然被排除。
- **tps 口径**：从「整段耗时」改成「**首字 → 输出完毕**」，即 `tps = tokens / (总耗时 - 首字延迟)`，
  流式请求的首字时刻由 detect 报回来的 `ttft` 给。取样途中用「现在」当终点，边写边动。
  两个回退条件：非流式（一次性返回，没有首字时刻）、以及整条流被网关缓冲后一次吐完（输出窗口 ≈ 0，
  算出来不是 0 就是几万），这两种都退回按整段耗时算。窗口仍要求 ≥ 200ms 才显示 t/s。

表面上的代价是：同样一次回答，换算法后 tps 数字会明显变大（示例里 5.26 → 12.6），这不是网关变快了，
而是分母去掉了等首字的那段。看 tps 时先确认它是哪个口径。

#### 1.5.3 实站验证（new.xinjianya.top，Semi Design）

线上站点只做了最小化验证，全程共 **3 次页面加载**、**1 次 `/pg` 请求**（点一次「default」分组，故意不重试）：

| 观察点 | 结果 |
| --- | --- |
| `.semi-card` 数量 | `21`（1 张顶部「全部供应商」封面卡 + 20 张模型卡） |
| `.semi-card h3` / 注入的检测按钮 | `20` / `20`，封面卡 `injected=false` |
| 检测按钮几何 | 24×24，与复制按钮同行（`y` 相同），`x` 刚好在复制按钮左侧（右边界 ≤ 复制左边界） |
| 所属容器 | `flex items-center space-x-2 ml-3`，与复制按钮同一个父级 |
| 域名识别 | `localStorage['nad:site:v1']` = `{"new.xinjianya.top":{"ok":true,"why":"status-json"}}` |
| 分组浮层 | 「选择分组 · gpt-7-astra」「default ×0」 |
| 面板（未登录） | 状态「失败」，`0.41s`，`[HTTP 401] 无权进行此操作，未登录且未提供 access token` |
| 本轮脚本自身额外发出的请求 | 只有一次 `/api/status`（识别站点），`/pg` 只有点击后那一次 |

未登录时面板那份 401 是**预期结果**：脚本走的是登录态（`/pg` 认 cookie / JWT），没有登录就没有凭证。
登录后同一路径会正常返回内容。这也顺带验证了「失败的报错能原样显示出来」这条链路。

![半设计皮肤的注入效果](img/semi-card-row.png)

![选择分组的浮层](img/semi-popover.png)

#### 1.5.4 专项（详情抽屉里的按钮 / 面板 TPS 数据块）

**一、详情抽屉里的检测按钮点了没反应。**

现象：点卡片进详情后，模型名右边有个按钮，点了毫无反应。

根因不是事件没绑上，而是**那个位置根本不是脚本的按钮**。详情是 Semi 的 Sidesheet：URL 仍是 `/pricing`，抽屉盖在列表上面，
自带 `<div aria-hidden="true" class="semi-sidesheet-mask"></div>` 铺满全屏。列表卡片上的 `[data-nad-detect]` 还在原来的坐标上，
正好被遮罩盖住。Playwright 复现时报的是

```
Locator.click: Timeout 30000ms exceeded. ... from <div class="semi-portal">...</div> subtree intercepts pointer events
```

用 JS 直接 `el.click()` 绕过遮罩，浮层能正常弹出——说明按钮本身是好的，纯粹被挡。用户看到的「名称右边那个按钮」其实是抽屉标题行里
站点自己的两个图标：OpenAI 图标（`<svg><title>OpenAI</title></svg>`）和复制图标（`span.semi-icon-copy`）。

修法：新增 `DETAIL_HOST_SELECTOR`（`.semi-sidesheet-title` / `.semi-sidesheet-header` / `.semi-modal-title` / `.semi-modal-header` /
`[class*="sidesheet"] [class*="title"]` / `[class*="drawer"] [class*="title"]`），在容器内部**自己插一个按钮**，挂在标题的层级上，
遮罩管不到。几个实现细节：

- `ownText(el)`：`cloneNode` 后删掉 `svg, img, [role="button"], button, a, .semi-icon` 再取文本。否则 SVG 里的 `<title>OpenAI</title>`
  会被当成标题文字，模型名启发式直接判废。
- `findDetailCopyAnchor(host)`：优先认 `.semi-typography-action-copy`、`[aria-label="copy"]` 等；没有再退到 `.semi-icon-copy` /
  `svg.lucide-copy` 的 `closest('button, a, [role="button"], span')`。
- `detailHosts()` 只保留最内层命中节点，避免头/标题两层各插一个。
- `sweep()` 里 `injectDetail()` **在路径判断之前**跑：详情可能是独立路由（`/pricing/:id`），不能因为「不在广场页」就不注入。
- `removeInjected()` 对带 `data-nad-sheet` 且仍在文档里的按钮放行，抽屉关掉后整棵子树消失，不需要手动清。
- `makeButton` 多一档尺寸：宽度 ≥ 14px 时用 20×20。详情页那个复制图标只有 `1em`（≈16px），照抄会把按钮缩成一个点。

实测（`_probe/test_v154_sheet.py`，纯 mock 复刻 mask z-index 1000 + 面板 1001）：抽屉打开后 `detectInTitle=1`，
检测按钮 rect `(915,30,22,22)`、复制 `(941,30,16,22)`，同行且在复制左侧；真鼠标点 `(926,41)` 后浮层 head 是
「选择分组 · gpt-7-astra」，`groups=[default ×1]`；抽屉关掉后按钮数回到 2，`errs=[]`。

真机（`_probe/test_real_sheet_fix.py`，只点一次模型名 + 一次标题栏按钮，点完分组就收工、不发 `/pg`）：`detectInTitle=1`，
检测 `(1021,36,26,26)`、复制 `(1051,41,16,16)`，点 `(1034,49)` 后浮层 head=「选择分组 · gpt-7-astra」、groups=`['default']`。

![详情抽屉标题旁的检测按钮](img/detail-sheet-button.png)

**二、面板「总耗时」右边加 TPS。**

chips 行现在依次是「分组 · 状态 · 总耗时 · **TPS** · 首字延迟」，TPS 紧跟总耗时。口径统一抽成 `tpsMs(totalMs, ttftMs, streamed)`：

- `streamed === false`（非流式）→ 整段耗时；
- 拿不到 `ttft` → 整段耗时；
- 否则 `win = total - ttft`，`win >= 200ms` 用 `win`，不足就退回整段耗时。

流式过程中 TPS 用「现在 − 首字时刻」实时跳动；面板最小化成一行时，那一行也带着同一个 TPS。

实测（`_probe/test_v154_tps.py`，mock 造 2.2s 首字 + 每 250ms 一片 ×8）：chips 是
`分组 default(x=629) / 成功(718) / 4.30s(765) / TPS(815) / 首字 2.21s`，`tpsRightOfTime=true`，
成功时显示 `TPS ~41.1 t/s`，title 为「按「首字之后 → 输出完毕」计时（2.09s）；总耗时含等首字的时间」；
切非流式后显示 `TPS 65.5 t/s`、总耗时 `0.92s`。

![总耗时右边的 TPS](img/panel-tps.png)


#### 1.5.5 专项（按钮压住「详情」胶囊 / 图标换回波形）

**一、检测按钮和卡片右上角的「详情」胶囊重叠。**

用户的卡片右上角是两颗控件：`[详情 ›]` 描边胶囊 + `[复制]` 图标，检测图标正压在「详情」两个字上。

先按老套路在 mock 里复刻三种骨架跑，只有「详情胶囊绝对定位、贴着复制按钮」那一种失败，报「与 ['详情'] 重叠」。
可把它调到最像真站的样子仍然不复现，于是加日志打印 `fixPlacement` 收到的 `card`，问题当场露出来：

```
card=flex items-start justify-between gap-2.5 hasPill=false sibs=1
card=workbench-model-card relative flex flex-col rounded-xl border p-3 hasPill=true sibs=7 cr=[114,135,340,98]
```

传进来的 `card` 是**卡片头部那一条**（高约 27px、只有 1 个兄弟节点），不是整张卡。两处连锁错误：

1. `siblingControls(card, btn)` 只在这个容器里找「详情」按钮 —— 头部那一条里没有，于是 `cross=false`，
   永远不进让位分支。
2. `findFreeSpot` 里，障碍物矩形来自 `getBoundingClientRect()`（**viewport 坐标**，如 `[1085,150,42,40]`），
   而候选位置 `left/top` 是**相对卡片**的局部坐标。两套坐标混着比，判断全错，即使进了让位分支也挑不出正确位置。

五处修改：

- `betterCardScope(start)`：从传进来的节点往上最多 8 层，命中 `[data-slot="card"]` 或类名
  `/(^|[\s_-])(model-)?card([\s_-]|$)/i` 就返回；实在没有就取第一个 `width>=160 && height>=80` 的祖先。
  `injectGeneric` 里在 `attach` 前套一层。
- `siblingControls`：扫完卡片内部后，再补扫**全文档**，只收 `card.contains(o)` 为假、
  且与按钮距离 ≤40px 的控件。这样即使卡片范围还是认小了，紧贴着的「详情」也会被算成障碍物。
- `findFreeSpot`：所有障碍物统一换算成卡片局部坐标（`left: rect.left - cr.left` 等），
  越界判断 `left < 2 || right > cr.width - 2`，相交判断留 3px 余量；先从复制按钮左侧由近到远扫
  （`gap = 4, 7, 10 ...`），排不下试右侧 4..44px，再试上下各 3 档。找到就把 `dataset.nadPlaced`
  记成 `free`，找不到才退回贴复制左侧并记 `corner`。
- `fixPlacement`：第一次只把 zIndex 抬到 40（应对铺满整张卡片的 `<a>` 叠层），120ms 后重新落位；最多 6 轮。
- `injectIntoCard` 的早退分支加复查：已注入的卡片每 700ms 便宜地跑一次 `fixPlacement`，
  因为有的站点是**hover 之后**才把「详情」胶囊渲染出来的，插按钮那一刻它还不存在。

8 种骨架的回归（`_probe/test_v155_overlap.py`，每种 3 张卡）：修之前 v2/v4 共 6 行失败，修完 `bad 0`。
落位实测 v2 `[343,149,28,28] placed=free gap=42`、v5（负 margin 贴一起）`gap=2`、
v8（详情 1.2s 后才出现）`gap=8`，全部 `topIsSelf=true`、`crosses=[]`、`leftOfCopy=true`。

真鼠标点击回归（`_probe/test_v155_click.py`，v1/v2/v8 三场景）：
`page.click('.workbench-model-card [data-nad-detect]')` 成功，浮层 `open=true`、
head=「选择分组 · gpt-6-luna」、groups=`['default 默认 ×1']`、`errs=[]`
—— 说明让位之后按钮没被自己的定位逻辑带跑偏。

**二、图标换回波形。**

`ICON_DETECT` 换回 lucide `activity`：

```js
const ICON_DETECT = '<svg ' + SVG_ATTRS + ' class="size-3.5" aria-hidden="true">' +
  '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>';
```

1.5.4 换十字准星的理由是「站点自己也会画延迟迷你图，波形容易混」，实际用下来浅底胶囊旁反而是准星太细看不清。

**三、真站验证（一次页面加载，不发 `/pg`）。**

`_probe/test_v155_real.py` 只打开一次 `/pricing`，不点任何按钮：

| 观察点 | 结果 |
| --- | --- |
| `.semi-card` / 注入数 | `21` / `20` |
| 抽样 6 个按钮 | 全为 24×24，`d="M22 12h-4l-3 9L9 3l-3 9H2"`（波形） |
| 中心点命中自己 | `true`（6/6） |
| 与卡片内其它控件相交 | `[]`（6/6） |
| 与复制按钮关系 | `leftOfCopy=true`，`gapToCopy=10` |
| `/pg` 请求数 | `0` |
| 其它请求 | 只有站点自己的 `/api/pricing`、`/api/status`、`/api/perf-metrics/summary` |

![详情胶囊、检测图标、复制按钮三颗并排](img/detail-pill-row.png)

![波形检测按钮紧挨在复制按钮左侧](img/wave-icon-real.png)

#### 1.5.6 专项（「首字」显示 1 秒多，但输出框里一个字都没有）

**一、症状。**

面板头一行写着「首字 1.03s」，可「模型输出」框到好几秒才出现第一个字；TPS 也算得离谱。
报错、截断、拼接这些都排除了，纯时间口径问题。

**二、用排除法收窄到唯一一条路径。**

先把「能设 `ttft` 却没让输出框出字」的所有可能列出来，一个个排除：

| 候选 | 结论 |
| --- | --- |
| `onDelta` 抛异常，`pushDelta` 已记 `ttft` 但渲染中断 | 否，`onDelta` 里只有赋值和 `textContent`，不抛 |
| 空白片 / 纯换行片 | 否，`pushDelta` 里 `pendWs` 把尾随空白挂起，`if (!s) return` 提前返回，不会记 `ttft` |
| 只带 `usage` 的空帧 | 否，`choices[0].delta.content` 是空串，同样被 `if (!s) return` 挡掉 |
| `: ping` 注释帧 | 否，SSE 解析里 `startsWith(':')` 直接跳过 |
| `think` 标记走 `thinkBuf` | 否，标记本身不进 `pushDelta` |
| **先发 `delta.reasoning_content`** | **是** |

`detect()` 里那一行是关键：

```js
if (ttft == null) ttft = now() - started;
```

它对 `type === 'content'` 和 `type === 'reasoning'` **一视同仁**。而面板把 `reasoning` 渲染到
「推理过程」框（`.nad-wrap-reason` / `.nad-reasoning`），只有 `content` 才进「模型输出」框（`.nad-content`）。
所以开了思考的渠道（新 API 里 `reasoning_content` 很常见）先刷一大段推理时：
输出框必然还是空的 → 面板却已经把这一刻记成「首字」→ 用户看到「首字 1 秒多，输出框没字」。

**三、写一个能复现的用例。**

`_probe/test_v156_ttft.py`：mock 造 5 种「首字之前」的 SSE 形态，页面里用 `requestAnimationFrame`
轮询记录两个时刻（相对 `t0`）：

- `window.__probe.content` —— 「模型输出」框（`.nad-content`）第一次出现非空文字的 `performance.now()`
- `window.__probe.reason` —— 「推理过程」框（`.nad-reasoning`）第一次出现非空文字的时刻

再用它们跟面板 chips 上的数字比。5 种形态：

| 形态 | 时序 |
| --- | --- |
| `baseline` | 干等 2s，每 250ms 一片正文 |
| `reason_first` | 1.0s 发两片 `reasoning_content`，3.0s 才发正文 |
| `empty_frames` | 300ms `: ping`、900ms `role:"assistant"+content:""`、1.5s `content:""`、2.5s 正文 |
| `ws_only` | 1.2s 发纯空白 `"\n\n"`，3.0s 正文 |
| `usage_first` | 800ms 只带 `usage` 的空帧，2.8s 正文 |

修之前 `reason_first` 报 **`首字 1.00s`**，而 `__probe.content` 是 **5650ms**、`__probe.reason` 是 **1027ms**
—— 症状完全对上；另外 4 种本来就自洽，说明问题只在推理段。

**四、五处改动。**

1. `detect()` 把首字拆成三个时间点：`ttft`（首个 token，含推理）、`ttftContent`（正文第一段）、
   `ttftReason`（推理第一段）。`pushDelta` 里首个 token 按 `type` 分别落点，后续各自补记，两个 `return` 都带上。
2. 面板 chips 新增 `<span class="nad-chip nad-ttfr">`（放在 `nad-ttft` **之前**，所以顺序是
   分组 · 状态 · 总耗时 · TPS · 推理 · 首字），`el.ttfr` 引用 + `clearResult` 里连 `title` 一起清空。
3. 完成时：`firstVisible = ttftContent != null ? ttftContent : ttftAll`，首字只认正文；
   `reasonGap = ttftContent - ttftReason >= 100ms` 时点亮「推理 X」chip，
   `title` 说明「推理框先出字、输出框到几秒才有正文」；首字 chip 的 `title` 记「输出框第一个字 / 首个 token 是谁」。
4. 流式实时也要点亮：推理首次到达 → `ctx.firstReasonAt` + 推理 chip；正文首次到达 → `ctx.firstContentAt` + 首字 chip。
   否则用户看着输出框空着、时间却在跑，还是会以为算错。
5. TPS 口径不动（`tpsMs(result.elapsed, result.ttft, result.streamed)`，起点仍是首个 token，
   因为 `completion_tokens` 把推理 token 也算进去了），只把 `title` 改清楚：
   「按『首个 token → 输出完毕』计时（X），其中前 Y 是推理段」。
   指纹页的 `rec.ttftMs` 同步改成优先 `res.ttftContent`，数字区才和耗时对得上。

**五、修后实测（同一用例）。**

| 形态 | 面板「首字」 | 面板「推理」 | 输出框实测 | 推理框实测 |
| --- | --- | --- | --- | --- |
| `baseline` | 2.00s | — | 2028ms | — |
| `reason_first` | **5.61s** | **1.01s** | 5660ms | 1043ms |
| `empty_frames` | 5.21s | — | 5250ms | — |
| `ws_only` | 4.20s | — | 4247ms | — |
| `usage_first` | 3.61s | — | 3653ms | — |

断言（±400ms，芯片是完成时一次写入、`__probe` 是 rAF 轮询，天然差一帧到几帧）：`bad: []` / `RESULT: ok`。
该用例已加进 `_probe/_regress_all.py`，全量 20 个用例 `FAILED: []`。

修好之后面板长这样（`reason_first` 形态，`_probe/shot_v156_reason.py` 截的）：

![推理段和首字分开计时](img/ttft-reason-chip.png)

![推理区先出字、模型输出框后出字](img/reason-then-content.png)

鼠标悬停在两个标签上分别能看到：

```
首字   title: 「模型输出」框里第一个字：5.61s；首个 token：1.00s（推理段）
TPS    title: 按「首个 token → 输出完毕」计时（4.61s），其中前 4.60s 是推理段；总耗时含等首字的时间
```

### 1.5.7 专项（站点 CSP 挡掉样本库 / 详情抽屉上浮的检测按钮）

这一版修的是两个「只在特定站点才出现」的问题。共同点是：都不是脚本自己的逻辑写错，
而是脚本「住在页面里」这件事跟站点策略的冲突。

#### 一、样本库更新失败：`Failed to fetch`

**现象。** 在 `https://api.tokentoken.bond/pricing` 点「更新样本库」，弹窗顶部报
`样本库更新失败：Failed to fetch`，样本库一直是「样本库未加载」，指纹检测也就用不了。

**定位。** 直接读这个站的响应头（`urllib` 拉一次首页就行，不用打浏览器）：

```
content-security-policy: default-src 'self'; img-src 'self' data: blob:;
  style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval';
  font-src 'self' data: https://api.tokentoken.bond;
  connect-src 'self' https://www.nodeloc.com; frame-src 'self'; ...
```

`connect-src` 只允许本站和 `www.nodeloc.com`。而脚本当时是 `// @grant none`，
油猴把整份代码跑在**页面上下文**里，访问 `https://lm.ikale.io/data/manifest.json`
就等同于页面自己发请求 —— 被 CSP 拦在发出之前，`fetch` 抛出的是
`TypeError: Failed to fetch`，连状态码都没有。

顺带排除了两个常见误判：

- **不是 CORS。** `lm.ikale.io` 返回 `Access-Control-Allow-Origin: *`、`Content-Type: application/json`，
  裸 `fetch` 在普通页面上是能过的。
- **换镜像这条路不通。** 试过 jsDelivr / GitHub raw / gcore 三条镜像路径，
  `gh/ikale-labs/fingerprint@main/data/manifest.json` 一律 404（仓库不存在），没有可换的源。

**修法。** 换传输通道，不换数据源：给脚本加 `@grant GM_xmlhttpRequest` + `@connect lm.ikale.io`，
样本库优先用 `GM_xmlhttpRequest` 下载（扩展上下文发的请求，既不受页面 CSP、也不受 CORS 限制），
拿不到这个接口时才退回 `fetch`。

`fpFetchBin(url)` 现在是三段式：

1. `fpFetchBinGm(url)` —— `GM_xmlhttpRequest`，`responseType: 'arraybuffer'`，45s 超时；
   只把「HTTP 404/500」当结果往上抛（上层要据此换目录重试），
   `status === 0`、`onerror`、`ontimeout`、同步抛异常都算「通道不可用」，
   把 `fpGmBroken` 置上，本次会话不再试它，直接退到 `fetch`。
2. `fpFetchBinFetch(url)` —— 原来的实现，原封不动（`credentials: 'omit'`、
   把「200 但返回 HTML」按 404 处理）。
3. 两条都失败、且异常是 `TypeError` / `Failed to fetch` / `NetworkError` 时，
   改成一句人话：`下载被浏览器拦住了（站点 CSP 的 connect-src 不允许 lm.ikale.io，或 GM_xmlhttpRequest 通道不可用）`。

有个兼容细节：`GM_xmlhttpRequest` 的探测顺序是 classic → `window.GM_xmlhttpRequest` → `GM.xmlHttpRequest`，
因为 Tampermonkey / Violentmonkey 对 classic 版本的回调行为最一致；
另外拿到 `arraybuffer` 时若被某些管理器退化成字符串，会逐字节还原成 `Uint8Array` 再用。

**验证。** `_probe/test_v157_csp.py` 用那个站的真实 CSP 头复刻页面，注入一个等价的
`GM_xmlhttpRequest`（把请求改道到本地 fixture，真机上由扩展发送，效果一致）：

| 场景 | 结果 |
| --- | --- |
| A1 有 GM 通道 | `样本库 79 个模型 · 构建于 2026-12-01`，`st=ok`，命中 4 次（manifest + bank 分片 + detector 两片），`errs=[]` |
| A2 没有 GM 通道 | `样本库加载失败`，提示行明确写出「被浏览器拦住 / CSP 不允许 lm.ikale.io」 |

#### 二、点开模型详情后，检测按钮浮在详情上面

**现象。** 在 `https://api.hcnsec.cn/pricing` 点卡片进详情（右侧抽屉），卡片上的检测图标
压在详情面板上面 —— 抽屉是「半透明磨砂 + 浮起」的观感，但按钮清清楚楚浮在上面。

**为什么会这样。** 这是两件事碰在一起：

1. **按钮的 z-index 是被逼高的。** 很多站点的整张卡片上铺了一层 `<a>` 当点击热区，
   `elementFromPoint` 永远命中那一层。脚本为了让按钮可点，`fixPlacement` 的 0 圈就把
   `z-index` 抬到 40，之后每让一次位 +10，最高能到 90 以上。
2. **抽屉常常没有 z-index。** Semi Design 的 `.semi-sidesheet`、以及不少自绘抽屉都是
   `position: fixed` 配 `z-index: auto`。按 CSS 绘制顺序，**正 z-index 的元素画在
   `z-index: auto` 的定位元素之上** —— 于是 40 > auto，按钮就浮到抽屉上面了。

所以「把抽屉的 z-index 调高」这类修法在脚本里做不了（那是站点自己的 DOM，改它容易被
框架重新渲染覆盖），只能让按钮主动让位。

**修法（结构性判断，不看 z-index）。** 新增 `viewportVeil()`：遍历
`[role="dialog|alertdialog"], .semi-modal, .semi-sidesheet, [class*="modal"|"drawer"|"sidesheet"|"dialog"|"mask"|"overlay"|"popup"]`，
逐个过五道筛子：

- 可见（`display` / `visibility` / `opacity` 都正常）；
- `position` 是 `fixed` / `absolute`；
- `pointer-events` 不是 `none`（装饰性光晕不算）；
- **里面不含模型卡片**（`el.querySelector('[data-nad-card]')` 为真就跳过）——
  这条专治「整个 app 外壳恰好是 fixed 定位」的站点；
- 中心点 `elementFromPoint` 命中的确实是它自己或它的后代（证明它真盖在页面上）；
- 是弹窗/抽屉（`role` / 类名 / 内嵌 dialog）且一个方向占过半屏，或者面积 ≥ 30% 视口（遮罩）。

命中就用 `applyVeil()` 给所有非详情页的检测按钮打上 `data-nad-veil` 并设
`visibility: hidden` + `pointer-events: none`，浮层一关立刻恢复。
`sweep()` 每次都会调它，但内部限流 260ms 一次；`fixPlacement` 开头对带
`data-nad-veil` 的按钮直接 return（藏起来时量出来的矩形没意义）。
另外 `placeBeside` 里的 z-index 也封了顶：`Math.min(60, 30 + attempt * 10)`。

**验证（三个用例，都是离线 mock，不碰线上站）。**

`_probe/test_v157_veil.py` —— 卡片 + 右侧抽屉（`fixed`、无 z-index、带遮罩），
这正是问题站点的形态：

| 场景 | 卡片按钮 | 按钮中心命中自己 |
| --- | --- | --- |
| B3 广场页（没开抽屉） | 8 个，全部可见，`z=6` | 8/8 |
| B1 抽屉打开 | 8 个全部 `data-nad-veil` + `visibility:hidden` | 0/8（点不到就一定点不到抽屉上的东西） |
| B2 抽屉关闭 | 8 个全部恢复可见 | 8/8 |
| B2+ 关闭后点第 2 张卡 | 分组弹层正常打开：「选择分组 · claude-sonnet-4.5」，`groups=['default 默认分组×1']` | — |

`_probe/test_v157_shell.py` 防误伤：「整页 app 外壳 `fixed` 包住所有卡片」时按钮必须仍然可见（3/3 可见），
「详情页标题行」注入的 `data-nad-sheet` 按钮也不能被藏（`veil=false`），角落的小气泡（`height 90px`）不该被当浮层。

#### 三、这一版之后的样子

- 站点有 CSP 挡跨域时：样本库照样能下（走 GM 通道）；实在没有 GM 通道，提示会直接告诉用户原因。
- 点开详情：卡片上的图标消失，抽屉里标题旁的图标照常可用；关掉详情，卡片上的图标回来。
- 全量离线回归 23 个用例 `FAILED: []`（新增 `test_v157_csp` / `test_v157_veil` / `test_v157_shell`）。

抽屉打开时，卡片上只剩站点自己的「详情」和 copy，检测图标主动让位：

![抽屉打开时检测按钮隐藏](img/detail-veil-on.png)

关掉抽屉，波形图标立刻回到「详情」和 copy 之间：

![抽屉关闭后检测按钮恢复](img/detail-veil-off.png)

### 1.5.8 专项（详情层类名认不出时，按钮浮在详情上且闪烁）

#### 一、现场

`api.hcnsec.cn/pricing` 点开模型详情后，卡片右上角的三个波形图标直接画在详情的统计卡片上（TPS / 平均延迟 / 成功率那一行），鼠标移上去还一跳一跳。v1.5.7 已经加了「有浮层就藏按钮」，为什么没生效？

#### 二、根因：v1.5.7 的浮层判定认的是「长相」，这站点的详情不长那个样子

v1.5.7 的 `viewportVeil()` 是这样找浮层的：

| 条件 | 这站点的详情层 |
| --- | --- |
| `role="dialog"` / `role="alertdialog"` | 没有 |
| 类名含 `modal` / `drawer` / `sidesheet` / `mask` / `overlay` | 没有（类名和弹窗毫无关系） |
| 里面嵌了一个 `[role=dialog]` | 没有 |
| 面积 ≥ 30% 视口 | 满足 |

前三条全不满足，第四条单独不够（判定要求「是弹窗 或 面积够大」里，`isDialog` 为假时按面积 ≥30% 兜底 —— 但后面还有一条「必须 `position: fixed/absolute`」。这层外壳本身是 `fixed`，问题出在前面的类名过滤把「候选」筛空了）。结论：**一层都不进候选，`viewportVeil()` 返回空，按钮照旧带着 `z-index:40` 画在详情上面。**

闪烁是另一个原因：`fixPlacement` 每次 sweep 都发现「按钮中心点命中的不是自己」（被详情层压住或压着详情层），于是抬 `z-index` → 120ms 后 `placeBeside()` 挪位置 → 下一轮再判再挪。按钮就在详情上跳。

#### 三、修法：不看长相，看「卡片那几个点最上面是谁」

```js
// 卡片上挑几个不会有按钮的采样点（中心 / 中心偏下 / 左下 / 卡片外侧过道），
// 问浏览器：这个点最上面是谁？
const top = document.elementFromPoint(x, y);
```

- 命中卡片自己 → 这张卡没被盖，立即返回（广场常态下每颗按钮每轮只测 1 次）；
- 命中别的元素 → 往上找到「那一层」：从命中点往上走，走到某个节点的**父节点开始包含卡片**时，这个节点就是与卡片并列的覆盖层（`coverLayer()`）。这样整页详情层哪怕是 `static`、挂在 `fixed` 外壳里也能认出来；
- 那一层还要过几道筛子（`isVeilCandidate()`）：不是 `#nad-ui-host`、不包含卡片、可见、接事件、**和卡片几何重叠 ≥50%**、面积 ≥22% 视口。页脚、侧栏这类「在卡片下面」的东西因此不会误判。

判定与 `z-index` 完全无关：按钮压在浮层上面（`z-index:40` vs `auto`）和按钮被浮层压住（`z-index:40` vs `5`），量出来的都是同一层。

时序上：

- 藏要快 —— 新增一条 260ms 的轻量节拍（`setInterval(() => applyVeil(false), 260)`），`applyVeil` 自身限流 120ms；详情一拉开，最迟两拍内按钮就没了；
- 放要稳 —— 恢复可见要连续两次都量到「干净」才动手（`__nadVeilClear`），浮层退场动画期间不至于闪；
- 一轮里量到「铺满视口」的详情层后，其余按钮直接沿用结论（`coversViewport()` + `fullVeil`），几十张卡片也不会每 260ms 做上百次命中测试；
- 屏幕外的卡片跳过（滚动回来时 `scheduleSweep` 会补）；
- `fixPlacement` 遇到「被别人的界面盖住」直接 `applyVeil(true)` 后返回，不再抬 z-index、不再挪位置 —— 闪烁的源头就断在这里。

#### 四、验证

| 用例 | 场景 | 结果 |
| --- | --- | --- |
| `test_v158_veil` C1 | 详情层 `z-index:auto`、类名无 modal/drawer（hcnsec 复刻） | 开详情后 8/8 按钮 `data-nad-veil` + `visibility:hidden`，中心点命中自己 0/8 |
| 同上 C2 | 鼠标在按钮原位置来回移动 12 次（1.4s） | 可见采样 0 次 —— 不闪 |
| 同上 C3 | 关掉详情 | 8/8 恢复可见，能点开「选择分组 · claude-sonnet-4.5」 |
| 同上 C5 | 详情层 `z-index:5`（比按钮的 40 低） | 同样 8/8 藏起来 |
| `test_v158_edge` D1 | 半屏右侧抽屉（38vw） | 只藏被它盖住的 2 张卡，其余 6 张照常可用 |
| 同上 D4 | 抽屉内滚动 | 隐藏状态不变，不闪 |
| 同上 D5 | 关闭后 60ms×6 连续采样 | 不会闪现（`__nadVeilClear` 要连续两次） |
| `test_v158_real` E1 | `new.xinjianya.top/pricing` 单次加载 | 20 颗按钮全可见、全 `topIsSelf`，`pg_calls=[]` |
| `test_v158_popover` F | 自己的「选择分组」弹层打开着 | 8 颗按钮仍全可见（弹层不算「别人的界面」），能正常选到分组 |
| 全量离线回归 | 26 个用例 | `FAILED: []` |

#### 五、这一版之后的样子

详情一拉开，卡片上的图标全部消失，详情标题旁那颗（`data-nad-sheet`）不受影响：

![详情层打开时卡片按钮全部隐藏](img/detail-layer-on.png)

关掉详情，波形图标回到「详情」和 copy 之间：

![详情层关闭后按钮恢复](img/detail-layer-off.png)

### 1.5.9 专项（展示名与模型 ID 分开的卡片 / 0 高 portal 外壳）

#### 一、现场

两条反馈都来自真实站点，且症状完全不同：

| 站点 | 症状 | 用户判断 |
| --- | --- | --- |
| `https://ai.1tim.com/pricing` | 每张卡点开都列出**全部分组**，随便选一个都提示「模型不可用」 | 「我怀疑测试用的是模型名称而不是模型 ID」 |
| `https://api.tokentoken.bond/pricing` | 点开详情，检测图标仍然浮在详情上面 | 「v1.5.8 之后还是浮着」 |

两站都只做了最小探测（1tim 一次页面加载；ttb 一次加载 + 一次点「详情」），全程没有发出任何 `/pg/chat/completions` 请求（`pg_calls=[]`）。

#### 二、1tim：不是「名字 vs ID」的取舍问题，而是名字根本没读到

卡片的真实结构（从 DOM 里抄下来的）：

```html
<div class="group/card model-card">
  <h3 title="claude-opus-5-5">Claude Opus 5 5</h3>     <!-- 展示名 -->
  <button aria-label="复制模型名称">claude-opus-5-5</button>   <!-- 内文才是 ID -->
  <dl>
    <div><dt>模型 ID</dt><dd><span title="claude-opus-5-5">claude-opus-5-5</span></dd></div>
    <div><dt>分组</dt><dd><span title="Claude">Claude</span></dd></div>
    <div><dt>端点</dt><dd><span title="openai">openai</span></dd></div>
  </dl>
</div>
```

`/api/pricing` 的 12 条记录里 `model_name` 全是小写 ID（`gpt-6.1-sol`、`deepseek-flash`、`claude-opus-5-5`…），`enable_groups` 各不相同（GPT / DeepSeek / 生图 / 测试用 / Claude / GLM / Kimi）。

老 `readModelName()` 在 `injectGeneric` 里被这样调用：从复制按钮往上找 host，**第一个能读出名字的祖先**就当卡片。1tim 的复制按钮外面还套了两层 `div`，第一层只有按钮自己、没有标题，于是走兜底：

```js
// 旧兜底（节选）
const t = card.querySelector('[title]');   // 撞上「分组」那一行的 <span title="Claude">
```

结果注入日志是这样的：

```
[NAD] injected Claude
[NAD] injected DeepSeek
[NAD] injected GLM
[NAD] injected GPT
[NAD] injected Kimi
```

`Claude` 这种名字在 `/api/pricing` 里当然查不到 → `groupsForModel()` 走 `else if (usable.length) listed = usable.slice()` → 把**全部可用分组**列出来 → 每个分组都不含这个模型 → 一律「模型不可用」。所以用户的怀疑方向对（名字确实不对），但真凶不是「ID 还是展示名」的选择，而是**读成了分组名**。

#### 三、读名字的新顺序

```js
function readModelName(card) {
  const idRow = readIdRow(card);            // ① 「模型 ID / Model ID」那一行的值
  if (idRow) return idRow;
  const copyText = readCopyText(card);      // ② 复制按钮的内文（多数站点就是 ID）
  if (copyText) return copyText;
  for (const el of card.querySelectorAll('[data-slot="card-title"], h3, h2, h4')) {
    const t = modelNameFromText(el.getAttribute('title') || '') || modelNameFromText(ownText(el));
    if (t) return t;                        // ③ 标题的 title 属性，其次标题文本
  }
  for (const el of card.querySelectorAll('[title]')) {
    if (nearLabel(el, NOT_NAME_LABEL)) continue;   // ④ 跳过「分组 / 供应商 / 端点」旁边
    const t = modelNameFromText(el.getAttribute('title'));
    if (t) return t;
  }
  // ⑤ 等宽字体文本 ⑥ td/strong/b/a
}
```

配套的两条守卫：

- `modelNameFromText()` 拒收带 `://` 或以 `www.` 开头的字符串 —— 有的站点页头有「复制 URL」，旁边的文字就是站点地址，被当成模型名会去查一个不存在的模型；
- `injectGeneric()` 跳过 `复制 URL / 复制链接 / 复制地址 / 复制代码`（中英文都算），页头不再长出检测按钮。

价格表匹配也从「精确查 Map」升级成三级：

```js
function pricingInfoFor(pricing, name) {
  const direct = pricing.map.get(name);                       // ① 精确
  if (direct) return direct;
  for (const [k, v] of pricing.map) if (k.toLowerCase() === name.toLowerCase()) return v;  // ② 忽略大小写
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');            // ③ 抹掉分隔符
  for (const [k, v] of pricing.map) if (norm(k) === norm(name)) return v;
  return null;
}
```

`groupsForModel()` 现在返回 `matched: !!info`。查不到时弹层标题后面会跟一行橙字「价格表未收录该模型名」，同时仍然列出全部分组（用户还能手动试），但不再让人以为「这模型真的支持所有分组」。

#### 四、ttb：0 高的 portal 外壳把浮层判死了

ttb 的详情是 portal 到 `body` 的抽屉，结构是：

```html
<div style="height:0">                                  <!-- ← 0 高外壳 -->
  <div class="fixed inset-0 z-50 bg-black/10"></div>    <!-- 遮罩 -->
  <div class="fixed z-50 bg-clip-padding ...">…复制模型名称…</div>   <!-- 抽屉本体 -->
</div>
```

v1.5.8 的 `foreignCover()` 在卡片中心点量到的确实是遮罩（`DIV.fixed.inset-0.z-50`），然后 `coverLayer()` 往上找「和卡片并列的那一层」：

```js
// 旧实现
while (n && n !== document.body) {
  const p = n.parentElement;
  if (card && p.contains(card)) return n;   // 撞到 0 高外壳就返回了
  n = p;
}
```

返回的 0 高外壳 `getBoundingClientRect()` 面积是 0 → `isVeilCandidate()` 里 `if (!r.width || !r.height) return false;` → 判成「不是浮层」→ 20 颗按钮（`z-index:60`）全浮在详情上。实测（`_probe/probe_159_ttb.py`）：

```
before  total 20  cardsVisible 20  veiled 0
after   total 21  cardsVisible 20  veiled 0   aboveOverlay 6   ← 还是浮着
```

修法：

```js
function coverLayer(hit, card) {
  let n = hit, best = null;
  while (n && n !== document.body && n !== document.documentElement) {
    const p = n.parentElement;
    if (!p) break;
    let r = null;
    try { r = n.getBoundingClientRect(); } catch (e) { r = null; }
    if (r && r.width && r.height) best = n;      // 只记有面积的层
    if (card && p.contains(card)) return best || n;
    n = p;
  }
  return best;
}
```

修后同一脚本：

```
after   total 21  cardsVeiled 20  cardsVisible 0   aboveOverlay 0   sheetVisible 1
```

抽屉里那份「复制模型名称」插出来的按钮打了 `data-nad-sheet`，**不在**隐藏范围内，点开能正常选分组（`选择分组 · apertium-en-ca / trial×0.01`）。

#### 五、半屏抽屉：只藏被压住的那几张

整页抽屉靠「遮罩铺满视口」就能判出来；半屏抽屉（右侧 38vw）不盖住卡片中心，`cardProbePoints` 的采样点可能全落在干净区域。补一条：

```js
// foreignCover() 末尾：再量按钮自己的中心点
const br = btn.getBoundingClientRect();
const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
if (hit && hit !== btn && !btn.contains(hit) && !hit.closest('#nad-ui-host')) {
  const layer = coverLayer(hit, card);
  if (layer && isVeilCandidate(layer, card, vArea, hit, /* loose */ true)) return layer;
}
```

`loose` 为真时跳过「必须盖住卡片 50%」那条（面积下限 `vArea*0.22` 仍在，hover 气泡照样排除）。同时 `foreignCover` 不再「中心点干净就提前收工」，卡片四个点全量完。

#### 六、验证

| 用例 | 场景 | 结果 |
| --- | --- | --- |
| `test_v159_name` N1 | 展示名 `Claude Opus 5 5` + ID `claude-opus-5-5` + 「分组 / Claude」行 | 注入名 = `claude-opus-5-5`，7/7 全对 |
| 同上 N2 | 每张卡弹层列出的分组 | 只列自己的 `enable_groups`（`Claude×1` / `DeepSeek×0.2` / `GLM×0.6`…） |
| 同上 N3 | 页头「复制 URL」 | 不注入（卡片数 = 模型数 = 7） |
| 同上 N4 | 价格表里没有的 `ghost-model-9` | 弹层标题带「价格表未收录该模型名」 |
| `test_v159_ttb` D1–D4 | 整页抽屉（0 高 portal 外壳） | 开详情 12/12 藏、`aboveOverlay 0`、抽屉内按钮可见可选、关掉 12/12 恢复 |
| 同上 D5 | 半屏 380px 抽屉、无遮罩 | 只藏被压住的 4 张，其余 8 张可用 |
| `probe_159_1tim` | `ai.1tim.com/pricing` 单次加载 | 12 张卡名字全为 ID，`pg_calls=[]` |
| `probe_159_ttb` | `api.tokentoken.bond` 一次加载 + 一次点详情 | `veiled 20 / visible 0 / aboveOverlay 0`，抽屉内按钮可点 |
| 全量离线回归 | 28 个用例 | `FAILED: []` |
