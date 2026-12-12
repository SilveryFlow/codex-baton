# 从云端接入 Windows：SSH / MCP

以下是部署模板，不会自动安装或修改 SSH。先完成 [本机验收](../README.md) 和 [多会话权限配置](CHANNELS.md)。本项目不需要从 Windows 反连云端，不启动面向公网的 HTTP 服务。

## 1. 选择入口，不要复用高权限密钥

| 对端能力 | 入口 | 数据格式 |
|---|---|---|
| 只会执行 SSH 或脚本 | `relay` | stdin 一个 UTF-8 JSON 对象，以 EOF 结束；stdout 一个 JSON 对象 |
| 可以启动 stdio MCP 客户端 | `mcp` | 持久 SSH 管道，标准输入输出为逐行 JSON-RPC，协商版本 `2025-06-18` |

建议先用 `relay`。两种入口权限相同，不是两个不同的频道。**不要在接收消息的 Codex 会话里给自己注册这个 MCP**，否则可能产生自发自收的循环。MCP 应在发件方配置。

### 宿主侧要求

- 确认正常登录的桌面用户、目标本地会话和 `CODEX_HOME`。共享同一份存储，不要复制登录凭据。若 SSH 用户与桌面用户不同，不要把 `.codex` 开放给整个账户；本版没有跨用户代理服务。需要管理员提供一个在正确用户上下文运行的受限入口。
- 新建**仅用于此桥**的受限入口，保留原有 DSH 通道。由管理员固定运行的程序、绝对路径、工作目录和环境，不解析客户端命令，不放行 shell、PTY、端口转发或文件传输。普通 SSH 账户能运行任意命令时，`relay` 的权限限制仅是应用约定。若 Muse 仍有同一台机器的全权密钥，也不能以此声称已隔离。
- 示例固定命令（用你实际的可信绝对路径替换；以下特意使用不带空格的目录，避免不同 Windows 默认 shell 的引号差异）：

```text
C:/Tools/node/node.exe C:/Tools/codex-baton/bin/codex-baton.mjs relay
```

- 需要 MCP 时为相应入口将末尾固定为 `mcp`。不要按 `SSH_ORIGINAL_COMMAND` 拼接或选择程序。可分别分配密钥和别名。Windows OpenSSH 的管理员密钥文件与普通用户不同；不要直接覆盖现有配置。由管理员按当前版本验证限制是否生效。[Windows OpenSSH 配置](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh-server-configuration) · [OpenSSH 手册](https://man.openbsd.org/sshd.8)
- 如指定 `BATON_CODEX`，它应是可信的**原生可执行文件**，不是批处理文件。`BATON_HOME` 指向绑定时使用的私有目录。不要让远端控制 PATH、NODE_OPTIONS、BATON_HOME、BATON_CODEX 或 CODEX_HOME。用户可写的路径不能当做适合高权限服务的安装位置。

## 2. 云端先查状态

对于多频道，先发送 `{"op":"channels"}`，再给 `status`、`ask`、`read` 等加上同一 `channel` 字段。若需唤起未加载的会话，在本机已登录桌面的终端前台运行 `node .\bin\codex-baton.mjs desktop`；不应从远程 SSH 服务进程里假定可以操作图形桌面。下面的 `status` 示例适用于已绑定 `default` 的情况。

在云端配置可信的 SSH 主机别名 `codex-baton`，通过独立渠道核实主机指纹。下例假设已设置服务器端固定入口，客户端的 `codex-baton relay` 只是固定请求文本。无需在远程 shell 里拼接问题。

```sh
printf '%s\n' '{"op":"status"}' | ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes codex-baton 'codex-baton relay'
```

还可先在宿主机项目目录做等价的**本地**标准输入测试（PowerShell 7）：

```powershell
'{"op":"status"}' | node .\bin\codex-baton.mjs relay
```

两边应看到同一 `pending`、`paused` 和 `remaining`。如果显示 `not_bound`，检查运行账户和状态目录，不要另绑一个线程。完成本机 `-Probe` 后需由主人 `resume --limit 3` 才能发新消息。

## 3. 云端选择一种调用方式

**独立脚本**：只需把 [peer.mjs](../examples/peer.mjs) 放在远端，使用 Node 和系统 ssh。`BATON_SSH` 仅允许主机别名，不接受任意参数。命令不传消息正文，禁用交互密码、转发和自动信任新主机。参见[给 Muse 的操作卡](MUSE.md)。

**仅 JSON**：消息由 JSON 编码器写入 stdin；不要将不可信文本直接拼入命令字符串。发完一条关闭 stdin。返回退出码非零时检查结构化 `error`；SSH 断线并不说明消息失败。例：

```json
{"op":"ask","id":"muse-hello-01","text":"你好，Codex。请只回复收到。","timeout":45}
```

```json
{"op":"wait","id":"muse-hello-01","timeout":45}
```

**MCP**：如果发件端支持 stdio MCP，参考 [examples/mcp.json](../examples/mcp.json) 配置单独的 `codex-baton-mcp` SSH 别名。客户端工具调用超时应大于 Baton 的轮询时长，预留 Codex 启动和 RPC 耗时。工具名为 `baton_channels`、`baton_threads`、`baton_new`、`baton_status`、`baton_send`、`baton_ask`、`baton_read`、`baton_wait`；工具参数与 JSON 请求一致，去掉 `op`。没有管理接口。长轮询的取消只取消等待，不停止桌面或撤回消息。

## 4. 上线验收

1. 先确认受限入口只接受指定接口，不能切换到管理子命令；无需实际操作其他线程。
2. Muse 发一条唯一编号、无副作用的消息；你检查原窗口是否直接显示原文，核对两端答复。`queued` 不是验收成功。
3. 同 ID、同文本再调用一次，核对只存在一条消息。不同内容复用 ID 应返回 `id_conflict`。
4. 在桌面主动发一条消息或插话。下一次查询应提示暂停或未决，不应将你的私人回合当成 Muse 的回复。然后验证桌面停止和本机暂停。
5. 关闭/丢失 SSH 连接时，用原 ID 继续查询。测试完执行 `pause`。如果尚有排队项，检查并 `cancel ID`。实际运行中的任务由桌面主人停止。
