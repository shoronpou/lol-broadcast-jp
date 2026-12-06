# Source Record 0.5.0（exeldro/obs-source-record、OBS 32 用 windows.zip）を OBS へ入れる（任意。クリーンなリプレイ保存に使う）。
# 使い方: リポジトリの直下で  powershell -ExecutionPolicy Bypass -File tools/obs/install-source-record.ps1
# 入れる場所: C:\ProgramData\obs-studio\plugins\source-record（管理者権限は要らない。消すときはこのフォルダを .trash へ移すだけ）
$ErrorActionPreference = 'Stop'
$url  = 'https://github.com/exeldro/obs-source-record/releases/download/0.5.0/source-record-0.5.0-windows.zip'
$sha  = 'DE144EB052FEA0B23EDC22D65F89A6B4F11AEF5ACA585670719B1C2AF9BF7769'  # GitHub のリリースに載っている値
$dst  = 'C:\ProgramData\obs-studio\plugins\source-record'
if (Get-Process obs64 -ErrorAction SilentlyContinue) { Write-Host 'OBS を閉じてから、もう一度実行してください。'; exit 1 }
$tmp = Join-Path $env:TEMP ('source-record-' + [guid]::NewGuid())
New-Item -ItemType Directory $tmp | Out-Null
$zip = Join-Path $tmp 'sr.zip'
Invoke-WebRequest -UseBasicParsing $url -OutFile $zip
$got = (Get-FileHash $zip -Algorithm SHA256).Hash
if ($got -ne $sha) { Write-Host "ハッシュが合いません（$got）。入れずに終わります。"; exit 1 }
Expand-Archive $zip (Join-Path $tmp 'x')
New-Item -ItemType Directory -Force "$dst\bin\64bit", "$dst\data" | Out-Null
Copy-Item (Join-Path $tmp 'x\obs-plugins\64bit\*') "$dst\bin\64bit\" -Force
Copy-Item (Join-Path $tmp 'x\data\obs-plugins\source-record\*') "$dst\data\" -Recurse -Force
Get-ChildItem $dst -Recurse -File | Select-Object FullName, Length | Format-Table -AutoSize
Write-Host '入りました。AI に「入れた」と伝えてください。'
