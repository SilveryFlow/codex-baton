# Codex Baton 2

开发版，未通过真实 Desktop 插话或 Muse 唤醒验收。Node.js ≥22.15，无第三方依赖。运行 `npm test` 进行隔离验证。

## 边界

只有 v2。新建独立状态目录，初始无授权；不导入、转换或回退。只允许一个受限对端。没有历史导出、远程审批、shell、路径参数或全局会话枚举。授权意味着允许对端向该原生线程提交输入，并收到可核实的纯对端回合的最终答复；请不要授权包含私密内容的线程。正文标签不是独立的 Codex 账号或安全边界。

- 本机设置 `BATON_V2_EXE` 指向原生可执行文件，`BATON_V2_STATE` 指向受保护的专用状态目录。用 `node bin/host.mjs allow THREAD_UUID` 授权，`revoke THREAD_UUID` 撤销并取消未发送的事件；撤销不撤回已提交给 Codex 的内容。
- Codex 在原生会话发表独立的可见 commentary：`【Codex → Muse · 提问】正文` 或 `【Codex → Muse】正文`。随后在同一线程把正文通过标准输入交给 `node bin/host.mjs question` 或 `message`。不是扫描或转发所有问句。用 `status EVENT_UUID` 分别看收到、唤醒、回答提交状态。
- 仅当宿主已有官方可连接的活动 app-server 时，才可使用实时插话及新建。独立 stdio 仅用于历史核对及明确选择的队列请求，不尝试接管活动线程。新建默认关闭，配置本地绝对项目路径后才支持，在只读沙箱下请求新建。队列确认不代表执行。
- 只在存在待核实输入时订阅原生文件变化，文件仅作为变化信号，正文通过 RPC 核实。连接恢复检查最近 12 个回合。缺少文件通知、clientId、完整输入或终态时间时可能无法确认，不能假定已完成。混合回合只发终态，不发回答原文。断线未确认事件以同一 ID 再投，确认唤醒后清空通知正文。

## 传输与接入

受保护的 SSH 强制入口是 `bin/forced.mjs`，仅接受原命令 `baton-v2`。部署者固定 Node 和脚本绝对路径、专用密钥来源、禁止转发与 PTY，并保护程序、配置及状态目录。相邻的本机私有 `host.json` 定义 peer、local（两端地址）、exe、home（Codex 数据目录）、state 和可选 project。不要允许远端指定运行环境。此仓库不安装服务、不更新密钥。

一条 UTF-8 NDJSON 流，以 `{"v":2,"type":"subscribe"}` 开始，收到 ready 后才发起操作。每个请求携带 v:2、type、稳定 id。rooms 只列已授权 UUID；create 不接受项目参数。send 指定 thread、text 和 mode（queue 或 steer）；reply 另带 question 事件 UUID。未知结果用原 ID、原文和原模式核实，不能换号盲重发。服务端接受 steer 不等于桌面已显示。

云端前台运行 `node bin/muse.mjs`，SSH 别名 codex-baton 必须已配置并验证主机密钥。`BATON_V2_ADAPTER` 指向云端受信任的本地 ES 模块，需由实际 Agent 运行环境实现四个导出：

- ready(submit)：保存提交函数；submit 接收完整 v2 请求。调用方保留未确认请求和 ID，重连后以相同请求确认。
- async wake(packet)：按 packet.thread 路由，按 packet.event 持久去重。仅在 Agent 实际被唤醒后返回 {event:packet.event, awakened:true}。仅写入队列不算成功。
- result(packet)：处理回执、错误及 watch_error；offline()：停用提交函数。切勿在回调中阻塞等待下一条事件。

活跃连接无周期拉取。仅连接异常时退避重连；未实现特定云平台的唤醒接口，不能以模拟 ACK 代替。
