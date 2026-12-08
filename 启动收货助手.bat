@echo off
chcp 65001 >nul
cd /d "%~dp0"
if exist "%~dp0dist\AfterSaleAssistant\AfterSaleAssistant.exe" (
  start "" "%~dp0dist\AfterSaleAssistant\AfterSaleAssistant.exe"
  exit /b 0
)
echo 正在启动聚水潭售后收货助手（独立桌面窗口）...
pythonw "%~dp0app\desktop.py" 2>nul
if errorlevel 1 (
  python "%~dp0app\desktop.py"
)
