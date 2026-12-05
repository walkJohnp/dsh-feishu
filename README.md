# DSH Feishu Bot Channel

[简体中文](README-ZH.md)

`@business-agents/dsh-feishu` connects a Feishu or Lark bot to DeepSeek Harness (DSH). Authorized users can message the bot directly or mention it in a group the bot has joined. DSH replies in the same chat or thread and remembers the conversation when that user follows up there.

Plugin `0.1.0` supports **DSH `0.2.3-alpha.2`**. The examples use the `web` profile. Before you begin, open a new chat in the DSH web interface and confirm that the default model replies.

## Install the plugin

### Install from Git (recommended)

In the DSH Web UI, open **Plugins → Add plugin** and enter the HTTPS Git repository URL:

```text
https://github.com/walkJohnp/dsh-feishu.git
```

Or install from the command line:

```sh
dsh --version
dsh plugin --profile web add "https://github.com/walkJohnp/dsh-feishu.git"
dsh --profile web --dump-config
```

Look for both `feishu-channel` and `@business-agents/dsh-feishu` in the configuration output to confirm that the profile includes the plugin.

### Install from an offline tarball

If your DSH host cannot access npm or GitHub, build a self-contained `.tgz` first using [Test and package from source](#test-and-package-from-source), then install it:

```sh
dsh plugin --profile web add "$PWD/dist/business-agents-dsh-feishu-0.1.0.tgz"
```

[DSH plugin installation guide](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.2/docs/user/develop/basic/publish.md)

## Set up the Feishu app

Create a custom app in the Feishu developer console, enable the **Bot** capability, and copy the **App ID** and **App Secret**. You do not need to look up your `open_id` in advance — you can bind your Feishu account with a one-time pairing code after DSH starts.

Direct messaging requires the first two permissions. Enable the others for the features you use.

| Feature | App permission |
| --- | --- |
| Receive direct messages | `im:message.p2p_msg:readonly` |
| Send messages or reply as the bot | `im:message:send_as_bot` |
| Receive group messages that mention the bot | `im:message.group_at_msg:readonly` |
| Read images, files, and quoted messages | `im:message:readonly` |
| Add a typing reaction to an incoming message | `im:message.reactions:write_only` |
| Read documents (Docx) | `docx:document:readonly` or `docx:document` |
| Create or edit documents (Docx) | `docx:document` |
| Resolve Wiki links | `wiki:node:read` |

To read or edit existing documents, share the relevant document, folder, or Wiki node with the app and grant it read or edit access. [Bot messaging](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/guide/faq) · [Download message resources](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-resource/get) · [Document permissions](https://open.feishu.cn/document/ukTMukTMukTM/uczNzUjL3czM14yN3MTN#16c6475a)

## Configure and start DSH

`DSH_HOME` defaults to `~/.dsh`.

1. Save the App Secret in the DSH credential store under `FEISHU_APP_SECRET`. You can also set a variable with that name in the environment of the DSH process or in `$DSH_HOME/.env`. Set `appSecretEnv` in the YAML file to the credential name. [DSH credential configuration](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.2/packages/credentials/credentials-local/README.md)
2. Add the entry below to `$DSH_HOME/profiles/web/cordis.patch.yml` and replace the sample App ID. If the file already contains `feishu-channel`, update its `config`. [Example configuration](examples/feishu.patch.yml)

```yaml
- id: feishu-channel
  config:
    appId: cli_0000000000000000
    appSecretEnv: FEISHU_APP_SECRET
    domain: feishu
    workspacePath: feishu
```

`allowedOpenIds` and `allowedChatIds` are both optional:
- Leave `allowedOpenIds` empty to bind your Feishu account automatically via a one-time pairing code in direct message (persisted in `$DSH_HOME/feishu/messages.sqlite`). Set `allowedOpenIds` explicitly if you want to manage multiple users or override the paired account from YAML.
- Leave `allowedChatIds` empty to let authorized users mention the bot in any group it joins. Add specific `oc_…` IDs to restrict group replies to those chats.

For Lark, set `domain` to `lark`. The `workspacePath` setting names a directory under the DSH workspace root and defaults to `feishu`. To pause the channel, set `enabled: false` in `config`.

Start DSH from the workspace you want the bot to use.

```sh
dsh --profile web
```

With DSH running, open **Events & Callbacks** in the Feishu developer console. Select the long connection option and subscribe to the **Receive message** event (`im.message.receive_v1`). Create and publish an app version to activate the permissions and event subscription. [Configure a long connection](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-)

## Pair, verify, and troubleshoot

Check the channel status from a second terminal:

```sh
cat "${DSH_HOME:-$HOME/.dsh}/feishu/status.json"
```

If `allowedOpenIds` is not configured and no account has been paired yet, `status.json` shows `"pairingRequired": true` and a one-time `"pairingCode"`. Send that pairing code to the bot in a **direct message** to bind your Feishu account. Once paired, the code is cleared and the bot confirms in Feishu.

Then send the bot a direct message such as “Please reply with OK.” A reply in Feishu confirms that the bot received your message, called the model, and delivered its response.

| What you see | What to check |
| --- | --- |
| `state` is `unconfigured` | Check `missing`. If `appSecret` is missing, `credentialRef` shows the credential name DSH is looking for. |
| `state` is `configuration-error` or `connection-error` | For a configuration error, check `error`, the settings, and the workspace path. For a connection error, read `error` and check the app credentials, selected domain, and host network. |
| `pairingRequired` is `true` | Send the `pairingCode` from `status.json` to the bot in a direct message (group messages cannot claim pairing). All other messages are ignored until pairing completes. |
| `state` is `connected`, but a new message gets no reply | If `lastMessageEventAt` did not change, check the event subscription and published app version. If the event arrived but `lastAcceptedMessageAt` did not change, check pairing/sender authorization, optional `allowedChatIds`, and which bot was mentioned. If both timestamps changed, inspect `inbox`, `outbox`, and the corresponding DSH session. |

## Features

- **Messages and attachments.** The bot accepts text, rich text, images, and files. Each message can contain up to 8 attachments, with limits of 8 MiB per image, 20 MiB per file, and 40 MiB in total. If DSH asks for tool approval or a follow-up answer, respond in the DSH web interface. The result is sent back to Feishu.
- **Scheduled replies.** When the DSH host provides the `schedule` service, tasks created from a Feishu conversation send their results back to the original chat or thread. The plugin stores session mappings and message queues in `$DSH_HOME/feishu/messages.sqlite`.
- **Documents.** Send a Docx or Wiki link with “Summarize this document,” or ask the bot to create a document, insert a Markdown table, or edit a paragraph. For Wiki links, the plugin looks up the node and uses the document tools on its associated Docx document.

| Action | DSH tools |
| --- | --- |
| Read a document or look up a Wiki node | `feishu_read_document`, `feishu_get_wiki_node` |
| Create a document | `feishu_create_document` |
| List document blocks or read one block | `feishu_list_document_blocks`, `feishu_get_document_block` |
| Insert, update, or delete document blocks | `feishu_insert_document_blocks`, `feishu_update_document_blocks`, `feishu_delete_document_blocks` |

## Project structure

```text
dsh-feishu/
├── README.md                        # English documentation
├── README-ZH.md                     # Simplified Chinese documentation
├── package.json                     # Package manifest, exports, dsh.bundle.patch, and files
├── assets/
│   └── icon.svg                     # Plugin icon (exported as ./icon)
├── config/
│   └── cordis.patch.yml             # Default DSH bundle patch
├── examples/
│   └── feishu.patch.yml             # Example user configuration
├── locale/                          # Localized plugin metadata (en.json / zh.json)
├── scripts/
│   └── pack-offline.mjs             # Build an offline .tgz with bundled dependencies
├── src/
│   ├── plugin.mjs                   # Plugin entry point (apply / Config / name / inject)
│   ├── config.mjs                   # Config schema and validation
│   ├── channel/                     # Messaging channel core
│   │   ├── attachments.mjs          # Streaming attachment validation and upload
│   │   ├── bridge.mjs               # DSH session bridge
│   │   ├── engine.mjs               # Task pump, first-DM pairing, and delivery loop
│   │   ├── messages.mjs             # Message parsing, pairing code, truncation, and splitting
│   │   ├── scheduled-turns.mjs      # Scheduled turn delivery observer
│   │   └── store.mjs                # SQLite persistence
│   └── feishu/                      # Feishu OpenAPI / SDK transport and document tools
│       ├── sdk.mjs                  # Feishu HTTP / WebSocket transport
│       ├── document-api.mjs         # Docx / Wiki REST client
│       └── documents.mjs            # DSH document tool registration
└── test/                            # Unit tests
```

## Test and package from source

Run these commands from the project root with Node.js 24.22.3 and npm. The tests use a mock Feishu API and temporary SQLite databases.

```sh
npm ci --ignore-scripts
npm test
npm run pack:offline
```

The resulting self-contained offline package is `dist/business-agents-dsh-feishu-0.1.0.tgz`.
