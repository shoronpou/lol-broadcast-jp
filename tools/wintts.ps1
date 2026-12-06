# Windows 標準の日本語音声（OneCore: Ayumi・Haruka・Sayaka＝女声、Ichiro＝男声）で読み上げを WAV にする常駐ワーカー。
# 標準入力に1行1件の JSON {"id","text","voice","rate","pitch"} を受け、標準出力に {"id","ok","b64"|"error"} を1行で返す。
# {"cmd":"voices"} で入っている声の一覧を返す。署名済みの Windows の部品だけを使う（新しい実行ファイルは足さない）。
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
function Wait-Op($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $null = $task.Wait(-1); $task.Result }
$synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
$all = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices
function Send($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 4)); [Console]::Out.Flush() }
Send @{ ready = $true }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $req = $null
  try {
    $req = $line | ConvertFrom-Json
    if ($req.cmd -eq 'voices') {
      Send @{ id = $req.id; ok = $true; voices = @($all | ForEach-Object { @{ name = $_.DisplayName; lang = $_.Language; gender = [string]$_.Gender } }) }
      continue
    }
    $v = $all | Where-Object { $_.DisplayName -eq $req.voice } | Select-Object -First 1
    if ($v) { $synth.Voice = $v }
    $synth.Options.SpeakingRate = [double]($(if ($req.rate) { $req.rate } else { 1.0 }))
    $synth.Options.AudioPitch = [double]($(if ($req.pitch) { $req.pitch } else { 1.0 }))
    $stream = Wait-Op ($synth.SynthesizeTextToStreamAsync([string]$req.text)) ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
    $rs = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
    $ms = New-Object IO.MemoryStream
    $rs.CopyTo($ms)
    Send @{ id = $req.id; ok = $true; b64 = [Convert]::ToBase64String($ms.ToArray()) }
    $rs.Dispose(); $ms.Dispose()
  } catch {
    Send @{ id = $(if ($req) { $req.id } else { $null }); ok = $false; error = $_.Exception.Message }
  }
}
