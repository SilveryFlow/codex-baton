# 多会话接入 · 0.2

一个 `BATON_HOME` 面向一个可信的远端身份，可以管理多个本地 Codex 会话。每条请求明确指定 `channel`；省略时始终是 `default`，**不会切到最近聊天或跟随当前窗口**。在本机项目目录用 PowerShell 运行：

```powershell
$b = '.\bin\codex-baton.mjs'
node $b policy
node $b channels
```

## A. 只共享选中的已有会话（默认）

```powershell
node $b threads --search '前端' --limit 10
$thread = Read-Host '从列表复制准确 UUID'
node $b bind $thread --channel frontend --agent Muse --limit 3
```

继续绑定别的会话可以使用 `backend`、`review` 等不同别名，也可以用 `./Connect.ps1 -Channel frontend` 代替 `bind`。同一个 UUID 不会重复绑定。绑定的会话必须已完成至少一轮且队列为空。标题不是投递地址，重名不影响选择。所有别名统一小写，最长 48 个字符，仅字母、数字、`_`、`-`，以字母或数字开头。

云端通过 `relay` 的标准输入发送下列任一 JSON 对象，每次请求一条：

```json
{"op":"channels"}
{"op":"ask","channel":"frontend","id":"review-01","text":"请总结我们上次讨论的方案，只回答文字。","timeout":45}
{"op":"wait","channel":"frontend","id":"review-01","timeout":45}
```

`channels` 是账本中最近一次检查的状态，用 `status` 刷新指定频道。返回的回执只对应同一个频道的同一个请求，**换频道会被当作独立请求**。

## B. 允许对端选择任意符合条件的本地聊天（高权限，默认关闭）

```powershell
node $b policy --existing all --agent Muse --limit 2
```

**执行前确认**：对端能列出当前账号的本地互动会话 ID、名称和更新时间，并能在有上下文的会话里向模型提问。即使没有原始历史导出接口，模型也可能通过回答透露原有消息、文件或项目细节。`--limit` 是每个首次自动接入频道的额度，不是横跨所有会话的总额度。只为完全可信的对端开启；日常更建议用 A+C。

```json
{"op":"threads","search":"前端","limit":10}
{"op":"ask","channel":"<上一步返回的完整 UUID>","id":"discuss-42","text":"接着上次的问题，只说你建议的下一步。"}
```

`threads` 仅返回索引元数据，不转发 `preview`、路径、工具输出或正文。可能没有标题。分页时保持搜索条件，将 `nextCursor` 原样作为 `cursor`。仅支持当前 `CODEX_HOME` 与账号可见、非归档、可直接输入的顶层互动会话，来源限定 `vscode`、`cli`、`appServer`。不含云端、其他主机、其他账号、子代理、附属线程或临时会话。**不能把权限用在当前还在忙的未绑定线程上**；等目标已有一轮明确结束、队列清空后再试。首次选择准确 UUID 通过 `ask` / `send` 建立独立状态，后续由同一 UUID 寻址。已绑定 UUID 会复用别名的暂停和次数限制。

恢复 `node $b policy --existing bound` 会关闭对端目录，并隐藏和阻止 `auto` 频道。已显式绑定的 `bound` 和按授权新建的 `new` 频道仍保留。若需立即停止所有远端调用，用 `node $b policy --locked on`，同时检查队列和运行中的任务；它不会取消已接收的工作。

## C. 允许对端新开对话（独立授权）

主人先选一个干净的本地目录。`--new` 设置**还可新建几条**（0–20，不是增量），`--limit` 设置新建或首次自动绑定的每个频道能投递几条（1–50，含首条）。改设置不会重置已有频道的次数。新建不依赖 `--existing all`。

```powershell
$dir = Read-Host '输入专用空目录的绝对路径'
node $b policy --existing bound --workspace $dir --new 2 --limit 3 --agent Muse
node $b desktop
```

`desktop` 在**登录到图形桌面的本机终端**前台运行，按 Ctrl+C 停止。它只在本地取最近 120 秒的打开请求，使用 `codex://threads/<UUID>` 请求打开窗口，可能切换焦点。**不会**启动网络监听、自动安装服务或配置登录自启。SSH 会话未必能访问交互桌面，建议在本机运行它；不想自动切换时可用 `desktop --once` 取一个请求或手动 `open --channel roadmap`。打开请求过期不等于原生队列消息过期。两端需共用同一份 `BATON_HOME` 状态。

Muse 发起一条聊天：

```json
{"op":"new","channel":"roadmap","title":"版本计划","id":"intro-01","text":"我们来列下一版的目标。先只问我一个问题。"}
```

不加 `timeout` 立即返回 `thread`、`url`、`channel` 和回执；指定 `timeout` 会继续等待。首条完成后直接使用 `ask` 继续原会话：

```json
{"op":"wait","channel":"roadmap","id":"intro-01","timeout":60}
{"op":"ask","channel":"roadmap","id":"intro-02","text":"优先解决多会话切换。"}
```

- 只能使用全新别名（不可为 `default` 或 UUID）。题目和原文由对端提供，本机添加 `[Muse]` 等标记。对端不能选择目录、模型、权限或批准操作。
- `created:true` 表示此调用创建了会话；`queued` 仅为入队。**桌面真实打开与首轮完成是两件事**。空会话可能到首轮执行后才进入侧栏列表。若桌面未消费，可由主人手动打开返回的链接，或选择 `cancel`。不另起 CLI 模型兜底。
- 断线时只重试相同 `channel + id + title + text`，或通过 `read/wait` 查询。不同正文或题目复用别名会拒绝。创建前先预留名额；进程崩溃时可能保留 `creation_pending`，不自动重建或退款。请主人在桌面核实，避免重复开聊。

## 管理和升级

```powershell
node $b pause --channel roadmap
node $b status --channel roadmap
node $b cancel intro-01 --channel roadmap     # 仅当这一条仍在排队时
node $b resume --channel roadmap --limit 3   # 无未决项时重新放行
node $b policy --new 0 --existing bound        # 不再允许创建或任意选取
node $b policy --locked on                     # 关闭整个远端接口，包括读取
node $b policy --locked off                    # 主人重新开放；不重置各频道暂停
```

如果已在桌面确认任务结束而已有未决回执，先 `pause`，再 `resume --resolve <ID> --channel <名称>` 明确放弃该回执。`policy --new 0` 不撤销已建频道。关闭接口不会阻止拥有同账户任意 shell 权限的人绕过接口；请使用真正受限的 SSH 入口。

**从 0.1 升级**：先停掉旧入口并备份整个私有 `BATON_HOME`。首次运行读取账本的 0.2 命令时，旧绑定和回执会在一个 SQLite 事务内迁为 `default`。不要让 0.1 和 0.2 交替使用同一个目录，也不要把一个旧备份恢复到仍在接收消息的频道。
