param(
  [string]$Version = "1.0.0",
  [switch]$WithRuntime,
  [switch]$SkipInstaller
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

Write-Host "==> 1. 使用 PyInstaller 打包独立桌面程序 AfterSaleAssistant.exe ..." -ForegroundColor Cyan
pyinstaller --clean --noconfirm AfterSaleAssistant.spec
if ($LASTEXITCODE -ne 0) { throw "PyInstaller 打包失败" }

$AppDist = Join-Path $Root "dist\AfterSaleAssistant"
if (-not (Test-Path (Join-Path $AppDist "AfterSaleAssistant.exe"))) {
  throw "未生成 AfterSaleAssistant.exe"
}
Write-Host "    本体打包完成：$AppDist\AfterSaleAssistant.exe" -ForegroundColor Green

$RuntimeDir = Join-Path $Root "installer\runtime"
New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null

if ($WithRuntime) {
  $FfmpegExe = Join-Path $RuntimeDir "ffmpeg\ffmpeg.exe"
  if (-not (Test-Path $FfmpegExe)) {
    Write-Host "==> 2a. 下载 FFmpeg 静态录像组件..." -ForegroundColor Cyan
    $ProgressPreference = "SilentlyContinue"
    $ffZip = Join-Path $RuntimeDir "ffmpeg.zip"
    $ffUrls = @(
      "https://github.com/GyanD/codexffmpeg/releases/download/8.1.2/ffmpeg-8.1.2-essentials_build.zip",
      "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
      "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
    )
    $downloaded = $false
    foreach ($u in $ffUrls) {
      try {
        if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
          & curl.exe -fL --retry 2 --connect-timeout 20 -o $ffZip $u
          if ($LASTEXITCODE -eq 0 -and (Test-Path $ffZip) -and (Get-Item $ffZip).Length -gt 10MB) {
            $downloaded = $true
            break
          }
        } else {
          Invoke-WebRequest -Uri $u -OutFile $ffZip -UseBasicParsing
          if ((Test-Path $ffZip) -and (Get-Item $ffZip).Length -gt 10MB) {
            $downloaded = $true
            break
          }
        }
      } catch {
        Write-Warning "从 $u 下载失败：$($_.Exception.Message)"
      }
    }
    if (-not $downloaded) { throw "FFmpeg 组件下载失败（所有源均不可用）" }
    $tmpDir = Join-Path $RuntimeDir "_fftmp"
    if (Test-Path $tmpDir) { Remove-Item -Recurse -Force $tmpDir }
    Expand-Archive -Path $ffZip -DestinationPath $tmpDir -Force
    $found = Get-ChildItem $tmpDir -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
    if (-not $found) { throw "压缩包中未找到 ffmpeg.exe" }
    New-Item -ItemType Directory -Force -Path (Join-Path $RuntimeDir "ffmpeg") | Out-Null
    Copy-Item $found.FullName $FfmpegExe -Force
    Remove-Item -Recurse -Force $tmpDir, $ffZip
    Write-Host "    FFmpeg 已就绪：$FfmpegExe" -ForegroundColor Green
  }

  $Wv2Exe = Join-Path $RuntimeDir "MicrosoftEdgeWebview2Setup.exe"
  if (-not (Test-Path $Wv2Exe)) {
    Write-Host "==> 2b. 下载 Microsoft Edge WebView2 引导安装程序..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri "https://go.microsoft.com/fwlink/p/?LinkId=2124703" -OutFile $Wv2Exe -UseBasicParsing
    Write-Host "    WebView2 引导程序已就绪：$Wv2Exe" -ForegroundColor Green
  }
}

# 生成便携版 ZIP（清理可能残留的测试运行数据目录）
foreach ($d in @("data", "videos", "webview2-profile")) {
  $p = Join-Path $AppDist $d
  if (Test-Path $p) { Remove-Item -Recurse -Force $p }
}
$ZipOut = Join-Path $Root "dist\AfterSaleAssistant-Portable-v$Version.zip"
if (Test-Path $ZipOut) { Remove-Item -Force $ZipOut }
Compress-Archive -Path "$AppDist\*" -DestinationPath $ZipOut -Force
Write-Host "==> 便携包已生成：$ZipOut" -ForegroundColor Green

if (-not $SkipInstaller) {
  $isccCandidates = @(
    "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
    "C:\Program Files\Inno Setup 6\ISCC.exe",
    "$env:LocalAppData\Programs\Inno Setup 6\ISCC.exe"
  )
  $iscc = $isccCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $iscc) {
    $cmd = Get-Command iscc -ErrorAction SilentlyContinue
    if ($cmd) { $iscc = $cmd.Source }
  }
  if ($iscc) {
    Write-Host "==> 3. 使用 Inno Setup 编译智能环境检测安装包..." -ForegroundColor Cyan
    & $iscc "/DAppVersion=$Version" "/DAppDir=$AppDist" "/DRuntimeDir=$RuntimeDir" "/DOutputDir=$Root\dist\installer" "$Root\installer\setup.iss"
    if ($LASTEXITCODE -ne 0) { throw "Inno Setup 编译失败" }
    Write-Host "==> 安装包构建完成：$Root\dist\installer\" -ForegroundColor Green
  } else {
    Write-Warning "本机未安装 Inno Setup 6（ISCC.exe），已跳过本地 .exe 安装包编译。推送到 GitHub 后 Actions 会自动编译安装包并发布 Release。"
  }
}

# 生成 SHA256SUMS.txt 方便校验
$sumLines = @()
$sumTargets = @()
$setupFile = Join-Path $Root "dist\installer\AfterSaleAssistant-Setup-v$Version.exe"
if (Test-Path $setupFile) { $sumTargets += $setupFile }
if (Test-Path $ZipOut) { $sumTargets += $ZipOut }
foreach ($t in $sumTargets) {
  $h = (Get-FileHash -Path $t -Algorithm SHA256).Hash.ToLowerInvariant()
  $sumLines += "$h  $(Split-Path -Leaf $t)"
}
if ($sumLines.Count -gt 0) {
  $sumPath = Join-Path $Root "dist\SHA256SUMS.txt"
  [System.IO.File]::WriteAllText($sumPath, (($sumLines -join "`n") + "`n"), (New-Object System.Text.UTF8Encoding $false))
  Write-Host "==> 校验文件已生成：$sumPath" -ForegroundColor Green
}
