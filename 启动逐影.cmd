@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "ZHUYING_DATA=%~dp0data"
set "ZHUYING_START_BACKTRACK=1"
echo Zhuying: http://127.0.0.1:8765/
powershell -NoProfile -ExecutionPolicy Bypass -Command "$listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue; if ($listener) { exit 0 } else { exit 1 }"
if not errorlevel 1 (
    echo 逐影已经在运行，正在打开现有页面。
    start "" "http://127.0.0.1:8765/"
    pause
    exit /b 0
)
echo Keep this window open while using Zhuying.
python -m uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8765
pause
