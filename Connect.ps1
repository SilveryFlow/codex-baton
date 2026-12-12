# 本机向导。默认只绑定，不发送；-CheckOnly 只读检查；-Probe 明确发送一条联调消息。
[CmdletBinding()]
param(
  [string]$Thread,
  [string]$AgentName = 'Muse',
  [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$')]
  [string]$Channel = 'default',
  [switch]$CheckOnly,
  [switch]$Probe
)
$ErrorActionPreference = 'Stop'
if ($CheckOnly -and $Probe) { throw '请只选 -CheckOnly 或 -Probe。' }
$cli = Join-Path $PSScriptRoot 'bin\codex-baton.mjs'
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
if (-not $Thread) {
  Write-Host '在 Codex 桌面端打开愿意共享的本地会话，确保至少完成一轮对话。'
  $Thread = Read-Host '粘贴该会话 ID 或 codex://threads/ 链接'
}
if ($Thread.Trim() -notmatch '^(?:codex://threads/)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/?$') { throw '请粘贴完整的本地会话 UUID。' }
$Thread = $Matches[1]
$originalEncoding = [Console]::OutputEncoding
try {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  $result = & $node $cli doctor $Thread
  if ($LASTEXITCODE -ne 0) { throw ($result -join "`n") }
  $info = $result | ConvertFrom-Json
  Write-Host "Codex $($info.version) · 队列与历史可读。仅凭此项不能确认窗口已加载。"
  if ($CheckOnly) { Write-Output $result; return }
  if (!$info.baselineReady) { throw '请先在桌面完成一轮对话，并清空该会话的待发队列。' }
  Write-Host "即将把频道 $Channel 绑定至 $Thread，发送方 $AgentName，默认仅放行一条。不会修改 SSH。"
  if ($Probe) { Write-Host '将投递一条标有“本机联调”的消息，使用该会话的模型和额度。' }
  if ((Read-Host '确认是无私密内容的专用会话？输入 YES 继续') -cne 'YES') { Write-Host '已取消。'; return }
  & $node $cli bind $Thread --agent $AgentName --limit 1 --channel $Channel
  if ($LASTEXITCODE -ne 0) { throw '绑定失败；已有绑定时请直接使用 status 检查，不要覆盖。' }
  if ($Probe) {
    $rid = 'local-' + [guid]::NewGuid().ToString('N')
    Write-Host "本机测试编号：$rid。请观察原生桌面会话。"
    & $node $cli ask $rid '【本机联调，并非远端来信】请只回复 BATON-OK，不调用工具。' --timeout 60 --channel $Channel
    Write-Host "超时请按原编号查询：node .\bin\codex-baton.mjs read $rid --channel $Channel"
    Write-Host '确认桌面显示无误后，再运行 resume --limit 3 并指定相同的 --channel 放行后续消息。'
  } else {
    Write-Host '已绑定，未发送消息。下一步：按照 docs/SSH.md 配置受限入口，再请对端发一条测试消息。'
  }
} finally { [Console]::OutputEncoding = $originalEncoding }

