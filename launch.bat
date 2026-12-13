@echo off
rem ============================================================
rem  Luping Recorder - launcher (ASCII only on purpose)
rem  Starts the local server + the app window, then exits right
rem  away so no console window is left on screen.
rem ============================================================
setlocal
cd /d "%~dp0"
if not exist "logs" mkdir "logs"

set "NODE_EXE="
rem 绿色版：优先使用包内自带的运行时（无需安装 Node.js）
if exist "%~dp0runtime\node.exe" set "NODE_EXE=%~dp0runtime\node.exe"
if not defined NODE_EXE for %%i in (node.exe) do if not "%%~$PATH:i"=="" set "NODE_EXE=%%~$PATH:i"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE (
  echo [%date% %time%] Node.js runtime not found. >> "logs\launcher.log"
  echo.
  echo   Node.js not found. Please install Node.js first.
  echo.
  pause
  exit /b 1
)

"%NODE_EXE%" "%~dp0start-hidden.js"
exit /b 0
