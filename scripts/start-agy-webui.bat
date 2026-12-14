@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ERRORLEVEL="
set "PROXY_JS=%~dp0https-proxy.mjs"
set "PROXY_MODE="

if /I "%~1"=="--status" set "PROXY_MODE=--status"
if /I "%~1"=="--stop" set "PROXY_MODE=--stop"
if /I "%~1"=="--restart" set "PROXY_MODE=--restart"
if defined PROXY_MODE goto run_command
if "%~1"=="" goto menu
>&2 echo Usage: start-agy-webui.bat [--status ^| --stop ^| --restart]
exit /b 2

:run_command
call node "%%PROXY_JS%%" %PROXY_MODE%
exit /b %ERRORLEVEL%

:menu
title AGY WebUI (HTTPS)
call node "%%PROXY_JS%%" --status
if "%ERRORLEVEL%"=="1" goto start
if not "%ERRORLEVEL%"=="0" exit /b %ERRORLEVEL%

echo.
echo AGY WebUI is already running.
echo Choose an action:
echo   [R] Stop existing server and restart
echo   [S] Stop existing server only
echo   [Q] Cancel and exit
echo.
call choice /C RSQ /N /M "Select (R/S/Q): "
if "%ERRORLEVEL%"=="1" goto restart
if "%ERRORLEVEL%"=="2" goto stop
if "%ERRORLEVEL%"=="3" exit /b 0
exit /b %ERRORLEVEL%

:start
echo Starting AGY WebUI with local HTTPS proxy...
goto run_and_pause

:stop
set "PROXY_MODE=--stop"
goto run_and_pause

:restart
echo Restarting AGY WebUI with local HTTPS proxy...
set "PROXY_MODE=--restart"

:run_and_pause
call node "%%PROXY_JS%%" %PROXY_MODE%
set "PROXY_EXIT=%ERRORLEVEL%"
pause
exit /b %PROXY_EXIT%
