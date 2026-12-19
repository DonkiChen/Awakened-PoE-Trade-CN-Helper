@echo off
chcp 65001 >nul
ver >nul
setlocal EnableExtensions DisableDelayedExpansion

rem Local game paths and intl baseline mode (auto | cdn | local).
rem Override via environment variables or CLI flags (e.g. --intl-mode cdn --sources intl_poedb).
if not defined INTL_GAME_PATH set "INTL_GAME_PATH=C:\Program Files\Epic Games\PathOfExile"
if not defined TENCENT_GAME_PATH set "TENCENT_GAME_PATH=C:\Program Files (x86)\流放之路(511)"
if not defined INTL_MODE set "INTL_MODE=auto"
if not defined NODE_USE_ENV_PROXY set "NODE_USE_ENV_PROXY=1"

for %%I in ("%~dp0..") do set "ROOT_DIR=%%~fI"
set "DAT_VIEWER_LIB=%ROOT_DIR%\poe-dat-viewer\lib"
set "DAT_EXPORT_FILES=%DAT_VIEWER_LIB%\dist\cli\export-files.js"
set "OVERLAY_EXPORTER=%ROOT_DIR%\scripts\exporter\export.mjs"

set "SKIP_BUILD="
for %%A in (%*) do (
    if /i "%%~A"=="--check" set "SKIP_BUILD=1"
    if /i "%%~A"=="--help" set "SKIP_BUILD=1"
    if /i "%%~A"=="-h" set "SKIP_BUILD=1"
)
if defined SKIP_BUILD if not exist "%DAT_EXPORT_FILES%" set "SKIP_BUILD="
if defined SKIP_BUILD goto :after_build

echo [INFO] Building poe-dat-viewer...
pushd "%DAT_VIEWER_LIB%"
if errorlevel 1 (
    echo [ERROR] poe-dat-viewer/lib directory does not exist: "%DAT_VIEWER_LIB%"
    exit /b 1
)
call npm install
if errorlevel 1 (
    popd
    echo [ERROR] npm install failed.
    exit /b 1
)
call npx tsc
set "TSC_STATUS=%ERRORLEVEL%"
popd
if not "%TSC_STATUS%"=="0" (
    echo [ERROR] TypeScript compilation failed.
    exit /b %TSC_STATUS%
)

:after_build
if not exist "%DAT_EXPORT_FILES%" (
    echo [ERROR] Built poe-dat-viewer module does not exist: "%DAT_EXPORT_FILES%"
    exit /b 1
)
if not exist "%OVERLAY_EXPORTER%" (
    echo [ERROR] Overlay exporter script does not exist: "%OVERLAY_EXPORTER%"
    exit /b 1
)

node "%OVERLAY_EXPORTER%" %*
exit /b %ERRORLEVEL%