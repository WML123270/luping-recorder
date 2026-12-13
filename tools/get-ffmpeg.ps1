# 下载 ffmpeg 到 bin/ffmpeg.exe（Windows）
#
# 用途：转码（WebM -> MP4）与缩略图兜底。没有它程序也能用，
#      只是浏览器不支持 MP4 录制时只能输出 WebM、且缩略图依赖浏览器截帧。
#
# 用法： powershell -ExecutionPolicy Bypass -File tools/get-ffmpeg.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$binDir = Join-Path $root 'bin'
$target = Join-Path $binDir 'ffmpeg.exe'

if (Test-Path $target) {
  Write-Host "已存在：$target" -ForegroundColor Green
  Write-Host "如需重新下载，请先删除该文件。"
  exit 0
}

if (-not (Test-Path $binDir)) { New-Item -ItemType Directory -Path $binDir | Out-Null }

$url = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'
$tmp = Join-Path $env:TEMP ("ffmpeg_" + [guid]::NewGuid().ToString('N') + '.zip')

Write-Host "下载中：$url"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing

Write-Host "解压中…"
$outDir = Join-Path $env:TEMP ("ffmpeg_" + [guid]::NewGuid().ToString('N'))
Expand-Archive -Path $tmp -DestinationPath $outDir -Force

$exe = Get-ChildItem -Path $outDir -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
if (-not $exe) { throw '压缩包里没找到 ffmpeg.exe' }

Copy-Item $exe.FullName $target -Force

Remove-Item $tmp -Force -ErrorAction SilentlyContinue
Remove-Item $outDir -Recurse -Force -ErrorAction SilentlyContinue

$ver = & $target -version 2>&1 | Select-Object -First 1
Write-Host "完成：$target" -ForegroundColor Green
Write-Host $ver
