# Codex Baton

**让远端 Agent 接着已有的 Codex 会话聊，或者新开一个话题。主人仍在原生桌面端观察、插话和停止。**  
A human-supervised bridge for local Codex chats. [多会话设置](docs/CHANNELS.md) · [English quick start](docs/EN.md) · [SSH / MCP](docs/SSH.md) · [给 Muse 的操作卡](docs/MUSE.md) · [安全边界](SECURITY.md)

`v0.2.0` · MIT · Node.js ≥ 22.15 · 零第三方运行依赖 · 实验性

```text
Muse / 其他 Agent ── SSH stdin ──▶ relay 或 mcp ──▶ 目标线程的原生队列
        ▲                              │                   │
        └──── 对应轮次的最终答复 ────────┘             本地 Codex 消费消息
                                                           │
                                                 你：观察、插话、审批、停止
```

它不会启动另一个 `exec resume` 来替桌面端回答。每次请求可以新开一个短暂的 `app-server --stdio` **客户端进程**读历史、操作队列，但不调用 `thread/resume` 或 `turn/start`。使用当前登录用户的会话存储，桥本身不要求 API Key，不开 HTTP 端口。

**验证范围**：在 Windows、Node 26.13、`codex-cli 0.177.1` 上，以隔离的 `CODEX_HOME`、真实的 Codex 队列及本机模拟模型验证了跨进程投递、消费、中文原文、MCP 回读、重试、主人插话保护及撤回。另用真实桌面模型分别完成了已有会话收发和新建会话首轮收发，核对了原生会话中的输入与回答。两次发件方均为本机测试程序，不是云端 Muse；没有验证实际 SSH 网络。**队列有回执不等于桌面已经展示**。下文的可见性检查是正式接入前的必要步骤。

## 三种用法，可独立授权

| 目标 | 本机主人设置 | 远端做法 |
|---|---|---|
| 只用指定的几个会话 | `bind UUID --channel frontend`，可绑定多个 | `ask` 指定 `channel: "frontend"` |
| 允许选择任意符合条件的本地会话 | 显式开启 `policy --existing all`（高权限） | `threads` 列标题，`ask` 指定完整 UUID |
| 允许自己开新话题 | `policy --new 2 --workspace <绝对目录> --limit 3` | `new` 指定新别名、ID、首条正文，之后按别名继续 |

**建议先指定会话，加有限的新建名额。** `all` 会向对端公开符合条件的会话标题和 ID，回答还可能透露原有上下文。默认关掉目录访问和创建。`policy --locked on` 可关闭所有远端调用。旧版数据会自动迁入 `default`。见[逐步设置与升级](docs/CHANNELS.md)。

若要自动打开不在前台的会话，在已登录桌面的终端运行 `node .\bin\codex-baton.mjs desktop`。该命令会请求打开新入队消息对应的窗口，可能切换焦点。也可以不运行，通过 `open --channel NAME` 手动打开。SSH 本身不保证能打开图形窗口。

## 第一次运行：先在本机验收

1. 在 Codex 桌面端新开一个**专用本地会话**，不要复用私人对话。选空目录或只读项目，关闭自动审批，先发「这是联调会话，不使用任何工具，只回复就绪」。等它完成，保持该窗口打开。不要同时用其他客户端恢复它。复制本地会话 UUID；也可以在该会话里让 Codex 只读返回 `CODEX_THREAD_ID`。
2. 在本目录打开 PowerShell，检查 `node --version` 和 `codex --version`。Windows 上需要可直接运行的 `codex.exe`，不是只有 npm 的 `codex.cmd`。如果 PATH 不准确，先设置 `$env:BATON_CODEX` 为已核实的本机原生可执行文件绝对路径。
3. 运行下面的向导。它会询问 UUID、先只读核对，输入 `YES` 后绑定并投递一条明确标有“本机联调”的消息。**这条消息会使用该会话的模型额度。** 不加 `-Probe` 只绑定不投递；`-CheckOnly` 不绑定也不投递。

```powershell
.\Connect.ps1 -Probe
```

4. **亲眼核对原窗口**：应看到 `[Muse] 【本机联调，并非远端来信】…` 和 `BATON-OK`，终端 JSON 应含 `phase: completed` 和匹配的 `answer`。首条完成默认关闸（`paused:true, reason:"limit"`），这是预期结果。未见原文或答复就不要放行。超时查同一 `id`，不要换 ID 重发。
5. 确认原窗口确实可见后，配置[受限 SSH 入口](docs/SSH.md)，再用本机 `resume --limit 3` 放行最多三条，交给 Muse 做一次低风险对话。**不要给她绑定、放行或审批的权限。**

### 不用向导，直接从源码运行

```powershell
$baton = '.\bin\codex-baton.mjs'
$thread = Read-Host '专用会话 UUID'
node $baton doctor $thread
node $baton bind $thread --agent Muse --limit 1
node $baton ask first-check '【本机联调】请只回复 BATON-OK，不调用工具。' --timeout 60
node $baton status
```

两种方式二选一。绑定只做一次，不会悄悄切到最近的会话。无需 `npm install`。如需全局短命令，可以在核对源码后安装本地包，或继续使用 `node <绝对路径>/bin/codex-baton.mjs`。**不要假定同名注册表软件包来自本项目。**

## 谁能做什么

消息命令和单频道管理命令都支持 `--channel 别名或UUID`。省略时使用 `default`，不会按最近活动切换。

| 操作 | 含义 | 远端可用 |
|---|---|---|
| `channels` | 已授权的频道与最近检查到的预算和暂停状态 | 是 |
| `threads` | 查询当前账号的本地互动会话 ID、标题、时间 | 仅 `all` |
| `new ID TEXT --channel NAME` | 创建会话并排队首条消息；可指定 `--title` 和 `--timeout` | 需新建名额 |
| `policy` / `open` / `desktop` | 设定访问权限、手动打开或前台处理打开请求 | 仅本机 |
| `status` | 仅报告本频道、闸门、剩余额度和待处理 ID，不列出其他会话 | 是 |
| `send ID TEXT` | 持久登记后只投递一次，返回回执 | 是 |
| `ask ID TEXT --timeout 45` | 投递并等待，超时不重发 | 是 |
| `read ID` / `wait ID --timeout 45` | 查询 / 等待指定回执，只有核对成功才返回最终答复 | 是 |
| `watch ID --timeout 60` | 按状态变化输出 JSON 行，不传工具输出或思维过程 | 仅本机 |
| `doctor UUID` / `bind UUID` | 检查、指定一个会话和发件人 | 仅本机 |
| `pause` | 立即禁止后续投递，不等于停止模型，也不自动清已有队列 | 仅本机 |
| `cancel ID` | 尝试撤回本频道仍在队列里且未改动的那一条；不会中断运行任务 | 仅本机 |
| `resume [--limit N] [--resolve ID]` | 主人检查后重新放行。`--resolve` 表示放弃该条未决回执，不会重发 | 仅本机 |

“仅本机”指这些命令不在 `relay` / `mcp` 接口里；**如果对方已经能运行任意 shell 命令，就没有这个权限隔离**。

## 在桌面接管

- 你可以直接插话或按停止。Baton 在每次投递前以及 `ask/wait/watch/read/status` 查询时核对用户输入。发现新的人类轮次、插话、编辑过的消息、异常队列或不唯一的回复，会暂停新投递并扣住有歧义的结果。不会把你的原话直接转发。
- 这是**按请求检查**，没有常驻监听器。桌面与桥不是原子事务；已排队的消息可能在插话后或重开客户端时执行。要立刻接管，先 `pause`，再在桌面停止运行中的任务或撤回未消费项。期间不要编辑要撤回的队列项。
- `status` 看 `pending`。已停止、队列已空且仍有未决 ID 时，确认不再需要该条回信后执行 `resume --resolve <ID> --limit 3`。若末轮状态模糊，先由主人在桌面完成一轮简短确认。没有未决项时直接 `resume --limit 3`。不自动审批、不抢占会话、不切到隐藏的备用模型。

## 回执与故障排查

`ok:true` 表示查询或登记成功，**只有 `phase:"completed"` 且带 `answer` 才有可用答案**。同一请求重试必须沿用同一 ID 和原文；一个频道同一时间只有一个待处理请求。

| 状态 / 错误 | 含义与动作 |
|---|---|
| `queued` | Codex 确认入队，尚未证明窗口消费。保持目标会话打开。 |
| `unconfirmed` | 投递结果未确定或正从队列转到历史；用原 ID `wait`。断线后不自动重投。 |
| `observed` | 已看到匹配输入，还没有可核验的最终答复。此状态不推断实时运行或审批。 |
| `held` / `paused` | 请主人检查桌面；不要自动放行。`limit` 表示本次获准的次数用完。 |
| `cancelled` / `abandoned` | 已撤回 / 主人放弃该回执；旧 ID 不会重新投递。 |
| `timedOut:true` | 等待窗口结束，不代表失败或取消。超时参数 1–300 秒，不含启动和在途 RPC 的额外耗时。 |
| `busy` / `changed` | 有未决消息或并发操作。先查状态，沿用原 ID。 |
| `not_bound` / `bad_target` | 核对桌面与入口的系统账户、`CODEX_HOME`、`BATON_HOME` 及准确 UUID。 |
| `codex_rpc` / `codex_closed` | 检查 `BATON_CODEX` 和应用版本。队列 RPC 是实验接口；遇到不兼容不做降级。 |
| `unavailable` | 原文、回复或身份不再一致，或已超出最近 128 轮的回查上限；回桌面查看。 |

默认将少量元数据放在 `%LOCALAPPDATA%\codex-baton\baton.sqlite`（其他平台使用 XDG 状态目录）。一个可信对端可在同一私有目录管理多个频道，使用绝对路径 `BATON_HOME` 指定；本机终端与 SSH 入口必须一致。不要为同一线程建多个独立账本，勿让不互信的对端共用一个目录。

## 开发与测试

```sh
npm test             # 纯离线测试，不需 Codex
npm run test:codex   # 本机原生 Codex + 隔离临时目录 + 127.0.0.1 模拟模型
npm pack --dry-run   # 预览 npm 包内容，不发布
```

[设计与验证](docs/DESIGN.md) · [贡献指南](CONTRIBUTING.md) · [MIT](LICENSE)。受 [dsh-baton](https://github.com/JialaoLiu/dsh-baton) 的交接体验启发，独立实现；不属于 OpenAI、Meta 或 DeepSeek。没有复制上述项目的实现，也不需要安装 dsh-baton。
