# DSH 飞书机器人通道

[English](README.md)

`@business-agents/dsh-feishu` 将飞书或 Lark 的应用机器人接入 DeepSeek Harness（DSH）。已授权用户可以直接私聊机器人，也可以在机器人所在的群里 @机器人。DSH 会把回复发回原会话，同一用户在同一聊天和话题里可以接着聊。

插件版本为 `0.1.0`，适配 **DSH `0.2.3-alpha.2`**。以下使用 `web` profile。开始前，请确认在 DSH 网页中新建会话时，默认模型可以正常回复。

## 安装

### 通过 Git 仓库直接安装（推荐）

在 DSH 网页界面打开 **插件 → 添加插件**，输入 HTTPS 仓库地址：

```text
https://github.com/walkJohnp/dsh-feishu.git
```

也可以在命令行中直接安装：

```sh
dsh --version
dsh plugin --profile web add "https://github.com/walkJohnp/dsh-feishu.git"
dsh --profile web --dump-config
```

在输出中找到 `feishu-channel` 和 `@business-agents/dsh-feishu`，表示插件已加入该 profile。

### 通过离线安装包安装

如果运行 DSH 的环境无法访问 npm 或 GitHub，先按文末步骤打包含全部运行依赖的 `.tgz`，再从本地文件安装：

```sh
dsh plugin --profile web add "$PWD/dist/business-agents-dsh-feishu-0.1.0.tgz"
```

[DSH 插件安装说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.2/docs/user/develop/basic/publish.zh.md)

## 准备飞书应用

在飞书开放平台创建企业自建应用，添加**机器人**能力，取得 **App ID** 和 **App Secret**。无需提前手动查询自己的 `open_id`——启动 DSH 后通过私聊发送一次性配对码即可自动绑定当前飞书账号。

私聊收发需要前两项权限，其余按实际使用的功能开通。

| 功能 | 应用权限 |
| --- | --- |
| 接收用户私聊 | `im:message.p2p_msg:readonly` |
| 以机器人身份回复或发送消息 | `im:message:send_as_bot` |
| 接收群内 @机器人的消息 | `im:message.group_at_msg:readonly` |
| 读取消息里的图片、文件和被引用的原消息 | `im:message:readonly` |
| 给已接收的消息添加“正在输入”表情 | `im:message.reactions:write_only` |
| 读取新版云文档（Docx） | `docx:document:readonly` 或 `docx:document` |
| 创建或编辑新版云文档 | `docx:document` |
| 解析知识库（Wiki）链接 | `wiki:node:read` |

读写已有文档时，还需将相应文档、文件夹或知识库节点共享给应用，并授予对应的阅读或编辑权限。[机器人收发消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/guide/faq) · [获取消息中的资源文件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-resource/get) · [云文档权限](https://open.feishu.cn/document/ukTMukTMukTM/uczNzUjL3czM14yN3MTN#16c6475a)

## 配置并启动

`DSH_HOME` 默认为 `~/.dsh`。

1. 以 `FEISHU_APP_SECRET` 为名，将 App Secret 保存到 DSH 凭据存储。也可以在启动 DSH 的进程环境或 `$DSH_HOME/.env` 中设置同名变量。YAML 里的 `appSecretEnv` 填凭据名称。[DSH 凭据配置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.2/packages/credentials/credentials-local/README.zh.md)
2. 将以下条目合入 `$DSH_HOME/profiles/web/cordis.patch.yml`，替换 App ID。若已存在 `feishu-channel` 条目，更新其 `config` 即可。[配置示例](examples/feishu.patch.yml)

```yaml
- id: feishu-channel
  config:
    appId: cli_0000000000000000
    appSecretEnv: FEISHU_APP_SECRET
    domain: feishu
    workspacePath: feishu
```

`allowedOpenIds` 和 `allowedChatIds` 均为可选配置：
- `allowedOpenIds` 留空时，启动后会在 `status.json` 生成一次性配对码，用户私聊发送配对码即可自动绑定其 `open_id` 并持久化到 `$DSH_HOME/feishu/messages.sqlite`。如需允许多个用户或通过配置覆盖已绑定账号，可显式填写 `allowedOpenIds`。
- `allowedChatIds` 留空时，已授权用户在机器人所在的任意群里 @机器人均可使用；如需限定特定群聊，可填入群的 `oc_…` ID。

国际版 Lark 将 `domain` 设为 `lark`。`workspacePath` 是 DSH 工作区根目录下的子目录，默认使用 `feishu`。要暂停通道，可在 `config` 中设置 `enabled: false`。

在预期的工作区内启动 DSH。

```sh
dsh --profile web
```

保持 DSH 运行，在飞书开放平台的**事件与回调**中选择**使用长连接接收事件**，订阅“接收消息” `im.message.receive_v1`。创建并发布应用版本，使权限与事件订阅生效。[长连接事件订阅](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)

## 配对、验证与排查

从另一个终端查看通道运行状态：

```sh
cat "${DSH_HOME:-$HOME/.dsh}/feishu/status.json"
```

如果未配置 `allowedOpenIds` 且尚未完成配对，`status.json` 中会显示 `"pairingRequired": true` 和一次性 `"pairingCode"`。在飞书中**私聊**机器人发送该配对码即可完成绑定；绑定成功后配对码立即失效，机器人会在飞书中回复确认消息。

随后私聊机器人发送“请回复收到”，看到 DSH 的回复即可确认消息收发和模型调用均已打通。

| 观察结果 | 检查项 |
| --- | --- |
| `state` 为 `unconfigured` | 查看 `missing`。缺少 `appSecret` 时，`credentialRef` 会给出 DSH 正在查找的凭据名称。 |
| `state` 为 `configuration-error` 或 `connection-error` | 前者检查 `error`、配置值和工作区路径，后者查看 `error`，核对应用凭据、所选域和宿主网络。 |
| `pairingRequired` 为 `true` | 将 `status.json` 中的 `pairingCode` 通过私聊发给机器人完成认领（群聊不支持配对）。配对完成前会忽略其他消息。 |
| `state` 为 `connected`，发送新消息后没有回复 | `lastMessageEventAt` 未更新时，检查事件订阅和发布版本。收到事件后若 `lastAcceptedMessageAt` 未更新，核对是否已完成配对、发信人授权、可选的 `allowedChatIds` 和 @对象。两项都更新后，查看 `inbox`、`outbox` 和对应的 DSH 会话。 |

## 使用能力

- **消息与附件**。支持文字、富文本、图片和文件。每条消息最多 8 个附件，单张图片上限 8 MiB，单个文件上限 20 MiB，合计上限 40 MiB。需要工具审批或补充回答时，在 DSH 网页中完成，随后结果会回到飞书。
- **定时回复**。宿主提供 `schedule` 服务时，从飞书对话中创建的定时任务会将结果发回原聊天或话题。会话绑定和收发队列持久化在 `$DSH_HOME/feishu/messages.sqlite`。
- **云文档**。可直接发送“总结这篇文档”并附上 Docx 或 Wiki 链接，也可以要求创建文档、插入 Markdown 表格或修改已有段落。Wiki 链接会先解析到对应节点，文档读写工具处理其关联的 Docx。

| 能力 | DSH 工具 |
| --- | --- |
| 读取正文、查询 Wiki 节点 | `feishu_read_document`、`feishu_get_wiki_node` |
| 创建文档 | `feishu_create_document` |
| 列出文档块、读取单个块 | `feishu_list_document_blocks`、`feishu_get_document_block` |
| 插入、更新、删除文档块 | `feishu_insert_document_blocks`、`feishu_update_document_blocks`、`feishu_delete_document_blocks` |

## 目录结构

```text
dsh-feishu/
├── README.md                        # 英文说明
├── README-ZH.md                     # 中文说明
├── package.json                     # 包清单、exports、dsh.bundle.patch 与打包文件列表
├── assets/
│   └── icon.svg                     # 插件图标（./icon 导出）
├── config/
│   └── cordis.patch.yml             # DSH bundle 默认注入配置
├── examples/
│   └── feishu.patch.yml             # 用户配置示例
├── locale/                          # 多语言元数据（en.json / zh.json）
├── scripts/
│   └── pack-offline.mjs             # 生成含运行依赖的离线 .tgz 安装包
├── src/
│   ├── plugin.mjs                   # 插件入口（apply / Config / name / inject）
│   ├── config.mjs                   # 配置 Schema 与校验
│   ├── channel/                     # 消息通道核心
│   │   ├── attachments.mjs          # 附件流式校验与上传
│   │   ├── bridge.mjs               # DSH Session 桥接
│   │   ├── engine.mjs               # 任务泵、首次私聊配对与收发调度
│   │   ├── messages.mjs             # 消息解析、配对码、截断与分片
│   │   ├── scheduled-turns.mjs      # 定时任务结果回传
│   │   └── store.mjs                # SQLite 持久化
│   └── feishu/                      # 飞书 OpenAPI / SDK 适配与云文档工具
│       ├── sdk.mjs                  # 飞书 HTTP / WebSocket 传输层
│       ├── document-api.mjs         # Docx / Wiki REST 封装
│       └── documents.mjs            # DSH 云文档工具注册
└── test/                            # 单元测试
```

## 从源码测试与打包

在项目根目录使用 Node.js 24.22.3 和 npm 执行以下命令。测试使用模拟的飞书 API 和临时 SQLite 数据库。

```sh
npm ci --ignore-scripts
npm test
npm run pack:offline
```

生成的离线安装包位于 `dist/business-agents-dsh-feishu-0.1.0.tgz`。
