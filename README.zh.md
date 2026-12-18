# dsh-llm-deveco

在 DeepSeek Harness 里使用华为 **DevEco Code** 的免费模型 —— 渠道当前提供 `DeepSeek-V4.1-Flash-1017`，走你自己的华为账号，不用到处复制 API Key。

插件做两件事：

1. **托管 DevEco OAuth 代理。** `proxy/` 是一个只监听环回地址的小型 HTTP 代理，对外提供 OpenAI Chat Completions（以及可选的 Anthropic Messages）接口，用华为账号令牌给请求签名，并自行续期。默认监听 `127.0.0.1:17128`。
2. **注册 `deveco-code` provider。** 指向该代理，并让模型列表跟随代理实际公布的内容自动更新。

全程在本机：代理只监听环回地址，除了 DevEco 自己的 API 之外不向任何地方发流量。

## 安装

1. 把这个仓库作为 DSH bundle 安装 —— 在 DSH Desktop 打开 *插件 → 添加插件*，或在终端执行：

   ```bash
   dsh plugin --profile <profile> add https://github.com/ocren0/dsh-llm-deveco
   ```

   （`<profile>` 是 DSH 实际使用的 profile，例如 `desktop`。）
2. 重启 DSH，让宿主加载插件。
3. 登录一次，见下节。

bundle 会插入一个 Loader 项：

```yaml
- insert:
    - id: dsh-llm-deveco
      name: dsh-llm-deveco
```

## 登录

在任意浏览器打开 **http://127.0.0.1:17128/v2/login**，走完华为账号流程。令牌由代理自己保存并在过期前续期，所以只需登录一次；`http://127.0.0.1:17128/v2/status` 可查看会话状态（`logged_in`、`user`、`expires_in_ms`）。

自检代理是否可用：

```bash
curl http://127.0.0.1:17128/v2/models
curl http://127.0.0.1:17128/v2/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"DeepSeek-V4.1-Flash-1017","messages":[{"role":"user","content":"hi"}]}'
```

然后在模型选择器里选 **DevEco Code**。

## 配置

所有键都可省略，默认值就是普通机器上该用的值。

```yaml
- id: dsh-llm-deveco
  config:
    port: 17128          # 首选代理端口
    extraPorts: 2        # 被占用时再试 17129、17130
    reuseExisting: true  # 端口上已有健康代理则复用；别人启动的代理我们绝不关闭
    displayName: DevEco Code
    modelIds: []         # 只显示这些模型 id；留空 = 代理列出的全部
    refreshMinutes: 10   # 每隔多久重读 /v2/models；0 表示不刷新
```

几个关键行为：

- **端口已被占用。** 如果端口上已经有健康的 DevEco 代理（例如你同时手动跑着代理），插件直接复用，并在关闭时保持原样；如果端口被别的东西占着，就按 `extraPorts` 往上找第一个空闲端口，自己启动代理。
- **模型目录。** 启动时从代理读取，之后每 `refreshMinutes` 重读一次。未登录的代理会用编译期写死的静态清单回答 `/v2/models`（而不是渠道真实目录），所以没有账号登录时插件显示自己的内置目录（`DeepSeek-V4.1-Flash-1017`），只有 `/v2/status` 报告 `logged_in: true` 之后才以代理为准。代理完全连不上时保留现有目录并记一条 warning，而不是把模型选择器清空。
- **DSH 侧不存凭据。** provider 只给代理一个固定的占位 key，真正的令牌始终留在代理自己的存储里。

## 令牌位置

代理把会话保存在 `<opencode 配置目录>/deveco-oauth/jwt.json`（0600 权限的 JSON 文件）。该目录依次取 `$OPENCODE_CONFIG_DIR`、`$XDG_CONFIG_HOME/opencode`、`~/.config/opencode`，所以在 Windows 上是 `%USERPROFILE%\.config\opencode\deveco-oauth\jwt.json`。删掉该文件即退出登录；`/v2/logout` 是更礼貌的做法。

## 说明

- 这是**非官方**集成。它用的是 DevEco Code 助手自己用的接口，走你自己的账号和它的免费额度。限流和配额取决于华为的策略，用于大量自动化时请自行评估风险。
- 代理来自 [`@wanghui-code/deveco-oauth`](https://www.npmjs.com/package/@wanghui-code/deveco-oauth)（MIT）；`index.js` 是 DSH 这一侧，负责托管代理并注册 provider。
- 插件的模型描述符一律声明为纯文本、不支持 reasoning effort，与上游模型自身的能力无关；工具调用回传仍按代理的规范化逻辑透传。

## 开发

- `index.js` —— provider 注册、代理生命周期和 `Config` schema。
- `lib/catalog.js` —— 不依赖宿主的纯函数：模型目录解析、端口候选顺序、模型描述符与 single-flight 刷新。
- `test/catalog.test.mjs` —— 这些纯函数的 `node:test` 测试。
- `proxy/` —— 内嵌的 DevEco OAuth 代理（`@wanghui-code/deveco-oauth`，MIT）；自带的 `package.json` 与已构建的 `dist/` 自包含。

用普通 Node（>= 20.11，无需安装依赖）即可跑测试：

```bash
npm test
```

## 许可证

MIT
