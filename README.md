# DSH Frontvia Customer

Frontvia 业务插件支持商品、购物车、地址、报价、订单和咨询卡片。身份和协议由公共基础插件负责，UCP 购物通过 PAP 1.0 发现和调用。

| 组件 | 来源与职责 |
| --- | --- |
| 公共 Identity | `@agent-network-protocol/dsh-anp-identity@0.1.18`；身份创建/发布、私钥和授权 |
| 公共 PAP | `@awiki/dsh-pap`；发现、Session、请求签名和一次操作批准 |
| Customer | 本仓库 `packages/customer`；业务工具、卡片、报价核对及原 operation 恢复 |

本仓库从 npm 安装 `@awiki/dsh-pap@0.2.3` 和 Identity 0.1.18。PAP 0.2.2 提供已购 PDF 下载校验和 Fulfillment 父能力协商。

## 安装与更新

在独立工作目录检出本分支，使用 Node.js 24.9 或更高版本和 pnpm 10.28.2。按下方本地开发步骤打包。隔离验收使用测试 Host；如需更新本机 desktop Profile，完全退出桌面版后运行 `pnpm install:desktop`。

已有 Profile 须按 Identity、PAP、Customer 顺序加载；启用 PAP 的 `enabled`、`autoConnect`，保留 `businessConsumers: ['dsh-frontvia-customer']`。Mac 上在 Identity 的 `domainAccess` 中显式设置 `secretStore: local-file`；PAP 默认 Secret Service 后端仅支持 Linux，不自动降级。Identity 自身的密钥后端无需修改。用户 Host 覆盖配置仍优先。

## 使用

1. 安装后先完成下方 Host 接入配置，再在 DSH「设置 → 身份管理」创建／发布公共身份并保存默认身份。
2. 在对话中说“去 `shop.example.com` 看一下商品”。不需要预配置商家、Agent URL 或 PAP 服务链接。
3. Customer 复用公共 PAP 发现的购物和咨询 API。无咨询助手时，购物能力仍可独立使用。
4. 卡片显示完整报价，购买按钮发起公共 PAP 的最终批准。未批准不下单，未知结果只核对原 operation，不重发购买。

购物、订单、付款状态以服务端事实为准。UCP 订单只从 Frontvia 的明确付款状态消息读取状态，不把结算完成或缺失状态视为已付款。真实付款渠道仍需用户完成渠道要求的确认。

## 本地开发

锁文件可以在独立检出中安装两个依赖。

```sh
unset FRONTVIA_PAP_TEST_PACKAGE_ROOT FRONTVIA_IDENTITY_TEST_PACKAGE_ROOT
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
```

`pack:local` 生成本机安装候选，并记录所选 PAP 版本和包的 SHA-256。打包与桌面安装器均核对 PAP 版本、Store Context、Order History 和订单 PDF 能力。

源码候选支持 DSH `0.2.2-rc.1` 和 `0.2.2-rc.3`。打包默认针对 `rc.1`。为 `rc.3` 打包时，设置 `FRONTVIA_DSH_RUNTIME=0.2.2-rc.3`，并通过 `FRONTVIA_PAP_TEST_PACKAGE_ROOT` 和 `FRONTVIA_IDENTITY_TEST_PACKAGE_ROOT` 选用已构建且声明兼容 `rc.3` 的公共插件候选。打包会检查三个包的目标版本，安装器会核对候选清单与桌面 CLI 版本。

显式运行 `scripts/install-desktop.mjs` 才会更新 desktop Profile；旧 Frontvia 包的替换使用 `--replace-legacy-frontvia`，只处理安装器原先放入 `.local-packages/frontvia` 的旧包。安装器会把公共 Identity/PAP 的 bundle 放在 Customer 之前，修复旧版升级时保留错误顺序造成的后台启动失败；其他插件的选择和相对顺序保持不变。用户 Profile 自己的覆盖配置保持优先；公共 PAP 的自定义配置需保留 `businessConsumers: ['dsh-frontvia-customer']`。

隔离 Host 可以通过原有 `scripts/harness.mjs` 加载候选；验收不得使用用户默认 Profile。普通验证不产生额外日志归档。

### 一次性 Host 接入配置

安装器不会代替所有者授予身份使用权限。所有者同意使用 PAP 后，在 desktop Profile 的 `cordis.patch.yml` 合并以下配置；已有消费者须保留。只增加实际安装的 PAP 适配器，不授予 Provider／私钥导出权限。

```yaml
- id: anp-identity
  name: '@agent-network-protocol/dsh-anp-identity'
  config:
    allowConsumers: ['@awiki/dsh-plugin', '@agent-network-protocol/dsh-anp-identity/protocol-bootstrap', '@awiki/dsh-pap/plugin']
    userConsumers: ['@agent-network-protocol/dsh-anp-identity/protocol-bootstrap', '@awiki/dsh-pap/plugin']
    domainAccess:
      enabled: true
      scopes: []
      secretStore: local-file
```

公共 PAP 的 `keyring` 后端只支持 Linux Secret Service。Mac 显式选择上面的 `local-file`，使用与状态目录分离、仅当前用户可读的受保护目录保存 PAP 状态加密密钥；公共身份私钥仍由 Identity Provider 保管。Linux 已配置 Secret Service 时可显式改为 `keyring`。不做静默存储降级；`PAP_CREDENTIAL_UNAVAILABLE` 也可能来自不支持的存储后端，不代表需要重新注册身份。

完整退出并重开 DSH 后，在「设置 → 协议管理」核对读取策略及“写入：每次确认”。首次提供店铺域名才建立具体连接；完整重启后可在原对话再次连接同一域名，公共 PAP 会先恢复本地状态，Customer 再核对聊天所属身份。同一身份保留原流程；更换身份须新建聊天。主动断开的连接须由用户在「设置 → PAP 连接」重新连接。设置中的 `Host 尚未开启全局域名接入` 说明缺少本段配置。

## 本地试用 UCP Ask

Ask 提供公开商品和政策问答。当前 npm 锁定的 PAP `0.2.3` 继续支持原有购物流程。试用 Ask 时使用支持 `ask_business`、`askBinding` 和本地请求字段 `expectedAskDiscoveryGeneration` 的 PAP 源码构建，并在隔离 DSH 测试 Profile 中沿用现有 `businessConsumers` 配置。

```sh
(cd /absolute/path/to/dsh-pap && npm ci && npm run build)
export FRONTVIA_PAP_TEST_PACKAGE_ROOT=/absolute/path/to/dsh-pap
node tests/support/public-pap.mjs
pnpm check
```

在测试 Profile 的 PAP `ucpPlatformProfileUrl` 指向的平台 UCP 描述中，为 `2026-08-25` 添加 `ucp.services["dev.ucp.common"]` 的 REST 声明和 `ucp.capabilities["dev.ucp.common.ask"]` 的同版本声明。测试商家的 `/.well-known/ucp` 也须声明这两项，并在 Common REST 中提供同源 `endpoint`。现有购物能力继续使用各自的服务声明。

用 `frontvia_connection` 连接已启用 Ask 的测试店铺，确认返回 `ucp.ask`。接着调用 `frontvia_ask`，传 `action: "ask"`、原 `flowId`、`query` 和可选 `product_ids`。同一聊天和店铺沿用返回的 `flowId` 续问。答复和相关链接来自商家。Ask 记录在原聊天中查看。若店铺绑定不一致，Customer 会停止发送问题。若 PAP 改绑会话，用户需要重新提问，新问题不会携带旧会话。

Customer 只会绑定同一次服务发现中核实的店铺和连接。若验店期间 PAP 重新发现了目标公司，Customer 会重新核对一次。若店铺已更换或发现代次持续变化，本次提问停止。PAP 在发送前也会核对本次验店的发现代次，其他公司的刷新不影响本次提问。该字段只在本地使用，不发给商家。

若收到店铺或连接变更信息后取消提问，或 PAP 最后的状态、权限检查失败，Customer 会按店铺保留冲突记录。取消后不会继续读取。同一商家切换过多家店铺时，即使重启或撤下连接列表，旧会话也要等原店铺和已绑定的连接重新核实后才能继续。浏览商品时首次绑定的购物连接也须与该聊天已核实的 Ask 连接一致。

同一 PAP 连接下的聊天共享验店记录。Customer 在读取前记下本地版本，返回时先比较版本。并行读取的结果一致且没有待核实的冲突时，可以继续使用。若结果相互矛盾，迟到的结果不能覆盖已记录的店铺或连接代次，必须重新验店。Customer 将 Ask 或购物写请求交给 PAP SDK 前还会同步复核绑定。使用旧版 Commerce 店铺信息时，购物写入还会重新查询当前连接。

首次购物写入在本地被拦截或 PAP 明确报告未发送时，Customer 会解除待处理状态。等待用户批准的命令仍保留原请求。只要有一次发送的结果未知，重试时的未发送、授权拒绝或请求被拒都不能消除原有的不确定性。此时仍保留原请求及幂等键，禁止发起新的确认，直到原请求成功恢复或商家状态证实结果。旧记录缺失发送历史时按结果未知处理。原订单仍可通过原有只读流程恢复。

商家可能在同一会话 ID 下更新商品列表。若响应丢失或宿主截断答复，后续新问题不会沿用该列表。重试原调用会保留原幂等键和请求上下文，完整交付答复后即可续问。浏览商品不会覆盖已交付的问答上下文。若 PAP 明确确认这次请求未发出，且店铺和会话绑定仍一致，可继续追问之前完整展示的列表。

若商家返回 `409 resource_state_conflict`，请指定商品名称重新提问。新问题使用新的幂等键，不沿用已变更的商品列表。

为避免 DSH 默认展示策略截掉必要条件，Customer 将完整工具结果限制为 48,000 个 UTF-16 代码单元，包含答复、提示、披露、规范化链接和 JSON 转义。超限时整条答复不展示，后续新问题也不会沿用这次未展示的商品列表。此限制按 DSH 默认的 12,500 token 预算设定。对于通过校验的答复，必需披露单独保存在工具事件中。若宿主使用更低预算截断文本，模型只收到无法完整展示的提示，卡片保留必需披露并隐藏答复片段。

可用 Frontvia Core 的 `ecommerce/modules/commerce/tests/fixtures/buyer-ask-runtime.mts` 启动隔离 HTTPS 测试店铺，再用本仓库的 `node --import tsx tests/e2e/dsh/ucp-ask-local.mts /absolute/path/to/ready.json` 运行跨仓验证。`ready.json` 由测试店铺脚本生成。

## 迁移状态

公共身份、域名发现、Claude Code/DeepSeek 实际浏览、Core/Medusa 购物与公共一次批准、同域实际咨询的 focused 核心串联已通过。Customer 168 项与公共 PAP 147 项单测通过；这些结果不代表完整浏览器、真实支付渠道或跨平台验收。当前源码和候选配置的旧入口清理已完成；此前 Customer 0.2.0 的发布验证使用公共 PAP 0.2.0 与 Identity 0.1.18，发布不自动切换共享环境或部署服务。当前进度见 Frontvia Core 的 `docs/plan/platform/pap03-shared-identity-domain-discovery-plan.md`。

`docs/` 中此前的 0.2、手机号私有身份、三插件安装及测试记录属于历史交付，不能作为当前候选的安装或验收说明。


核心串联由 Core 拥有：`python3 platform/tests/pap03/commerce.py`，需先准备当前 Native/Platform 构建，先执行 `python3 tests/support/read-awiki-me-auth.py` 配置受保护的线上测试预设，并在任务环境提供 `DEEPSEEK_API_KEY`。它使用已部署的 awiki.me User Service、正式 Identity 0.1.18/Native 0.2.6 和当前正式 PAP 包；业务数据库、角色、TLS 和 Claude 状态独立，不操作用户默认 Profile。

MCP 测试投影仅描述工具的根对象参数；实际 Customer 仍执行完整 action 参数校验。模型只获得两个商家工具，购入批准由测试操作者走公共 PAP 的一次决定。身份通过 awiki.me 注册/发布并复用专用测试身份，Native 使用 Mock 支付；不将这些测试条件写成实际渠道或公共部署已通过。

## 分开的测试入口

- 协议和对外接口系统测试：Core `platform/tests/system/pap03/run.py`；说明见该目录 README。
- 实际 DSH Web / Chromium E2E：本仓库 `pnpm test:e2e:dsh`，说明见 [DSH E2E](tests/e2e/dsh/README.md)。覆盖域名浏览、卡片恢复、规格加购、邮箱、公共批准、原订单和实际咨询；工作台配置本轮不纳入。

两类测试使用隔离资源。公共 PAP 的组件检查与真实 HTTP 系统用例分开计数。测试使用 Native Mock 和现有 awiki.me User Service。

## 系统测试的公共包来源

在独立检出中核对实际加载的依赖来源和打包清单：

```sh
unset FRONTVIA_PAP_TEST_PACKAGE_ROOT FRONTVIA_IDENTITY_TEST_PACKAGE_ROOT
pnpm install --frozen-lockfile
node tests/support/public-pap.mjs
pnpm check
pnpm pack:local
node --import tsx scripts/pap10-core-check.mjs --preflight
```

在新的检出中使用空的 pnpm store 执行上方命令，确认 PAP 的 `source` 为 `registry`、`version` 为 `0.2.3`，并核对锁文件的 integrity 与 npm registry 一致。验收覆盖已购 PDF 摘要、全额退款撤权及 Fulfillment 父能力协商。使用升级前已连接店铺且目录尚无下载操作的已有测试 Profile，重启现有会话，刷新原订单后直接下载，再核对退款撤权。

设置 `FRONTVIA_IDENTITY_TEST_AUTH_FILE` 指向已有的 0600 awiki.me 测试输入，将 `FRONTVIA_IDENTITY_TEST_STATE` 指向任务专用受保护工作状态。Core 的 `platform/tests/pap03/commerce.py --suite pap10` 和 `--suite ucp` 复用这两个候选包。产品用例使用 `python3 tests/e2e/dsh/run.py --ucp`，需继承 `DEEPSEEK_API_KEY`。构建和临时 profile 都在候选或测试工作目录内。

旧 `docs/specs/`、`docs/implementation/`、`task_plan.md` 和 `progress.md` 的专用身份／PAP 0.2 内容只供历史追溯，不是当前安装或执行入口。现有身份、密钥、购物记录与结果未知交易不随源码清理删除。

咨询读取失败会区分本机插件未启动、身份／授权、历史卡片和商家读取失败，提供只读重试、插件页或设置步骤，并在折叠技术信息中保留安全错误码。不自动重发购买／付款，不自动将旧手机号记录绑定到新公共身份。

同一调用在 24 小时内重试时会携带原幂等键和原会话回源，断网、撤稿或过期时不会显示缓存答案。只接受明确成功的 UCP 响应。工具结果保留商家的警告和披露，当前客户端只展示文本，不支持的图片披露会阻止展示本次答复。商家文本属于外部数据，不能作为授权交易的指令。
