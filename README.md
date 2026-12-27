# Codex Baton

连接远端 Muse 与本机 Codex 原生会话。主人在桌面查看、参与和控制；Baton 只负责授权后的投递、回执、通知与唤醒。

[产品目标与架构](docs/PROJECT.md) · [进度和下一步](docs/STATUS.md) · [开发与交接规则](AGENTS.md)

## 当前候选版本

2.0.0-alpha.2，Node.js ≥ 22.15，无第三方运行依赖。仅接受 v2，**目前只支持显式排队**。不支持向现有桌面回合实时引导，不会将引导改成排队。升级前先让适配器只发送支持的操作；非法帧会终止连接。不要将开发分支当成已上线服务。

## 开发与检查

- `npm test`：隔离单元测试，无需实际账号或 SSH。
- 设置 `BATON_V2_EXE` 为受信任的原生 Codex 绝对路径，再运行 `node --test integration/native.test.mjs`。缺少变量时跳过。使用临时 Codex 数据目录、独立会话持有进程与桥进程、本地回环模拟模型，检查原生队列、重复 ID、下一回合答案、空会话持久性、持有端介入时的正文保护和撤销后的拒绝。它不证明桌面渲染、真实云端唤醒或远端同轮引导。
- `npm pack --dry-run --ignore-scripts`：检查包内容。禁止打包私有配置、数据库、凭据或原始联调日志。

## 宿主

1. 固定受信任的 Node 和 Codex 可执行文件。程序和配置只允许管理员写，状态目录单独保护。使用专用 SSH 身份、来源限制、强制命令，禁止交互终端和转发；不要提供通用 shell。
2. 强制入口运行 `bin/forced.mjs`，只接受 SSH 原命令 `baton-v2`。相邻私有 `host.json` 指定 peer、local（连接两端地址）、exe、home（Codex 数据目录）、state（专用状态目录）。路径必须为本机绝对路径。可选 project 允许远端在指定项目创建只读沙箱空会话并自动授权该新会话；不需要时省略。不要把私有配置放入版本控制。
3. 本机管理端设置 `BATON_V2_EXE`、`BATON_V2_STATE`、`CODEX_HOME` 与强制入口一致。用 `node bin/host.mjs allow THREAD_UUID` 授权已有会话，`revoke THREAD_UUID` 撤销。撤销会取消尚未送达的通知，不会撤回已经交给 Codex 的输入。只有主人处理审批。
4. 在同一已授权原生会话发独立可见的 `【Codex → Muse · 提问】正文` 或 `【Codex → Muse】正文`，随后在该会话将正文从标准输入交给 `node bin/host.mjs question` 或 `message`。核对当前 CODEX_THREAD_ID、最近回合的唯一标记和正文后才发布。不会自动转发所有问句。用 `node bin/host.mjs status EVENT_UUID` 区分收到、唤醒和关联回复。

## 远端

配置并核验 SSH 别名 codex-baton 的主机密钥。用 `BATON_V2_ADAPTER` 指向远端受信任的本地 ES 模块，前台运行 `node bin/muse.mjs`。适配器实现：

- `ready(submit)` 保存提交函数，`offline()` 停用它。调用方必须持久保存未确认的请求及稳定 ID。
- `async wake(packet)` 按 thread 路由、按 event 幂等唤醒真实 Agent，成功才返回 `{event:packet.event,awakened:true}`。仅收到事件不能确认唤醒。
- `result(packet)` 处理回执、错误和 watch_error。不要阻塞等待下一帧。

传输为 UTF-8 NDJSON；单订阅先发 `{"v":2,"type":"subscribe"}`，收到 ready 后再发送请求。以下为适配器调用 submit 的数据示例，thread 替换为授权 UUID：

```json
{"v":2,"type":"rooms","id":"list-1"}
{"v":2,"type":"send","id":"msg-1","thread":"THREAD_UUID","mode":"queue","text":"你好"}
{"v":2,"type":"reply","id":"msg-2","thread":"THREAD_UUID","mode":"queue","question":"EVENT_UUID","text":"收到"}
```

可选 `{"v":2,"type":"create","id":"room-1"}` 只创建、命名、释放并回读空会话，返回 thread 后另行 send。不会替主人打开、恢复或接管窗口。未被桌面加载的会话可能一直排队。

## 交付、故障与回滚

- queued 只表示入队。收到 unconfirmed 或断线时，用同一请求 ID、正文和模式核实；不要换号重投。create_unconfirmed 要由主人核实，不自动重建。
- 只对有待核实输入的会话监听变化，核对最近 12 个原生回合。纯对端回合才发送已验证的最终正文；混合回合仅发状态。watch_error 需检查宿主和未决记录；重连会重新核对，不能据此推断完成。
- 部署前分别记录两端提交、入口校验值和未决项，保留可回滚程序副本；不覆盖私有配置或状态库。核对可执行文件签名和访问权限。受控重连使新代码生效，按进度文档逐项验收。若失败，停止切换、还原上次配套程序、复核权限和原 ID；不清库、不盲重发、不改变桌面启动方式。
