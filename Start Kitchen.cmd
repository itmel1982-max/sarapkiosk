@echo off
rem Opens the Kitchen Display System (starts the server if needed).
setlocal
set "PORT=3210"
if not "%KIOSK_PORT%"=="" set "PORT=%KIOSK_PORT%"
call "%~dp0scripts\open-page.cmd" "%PORT%" "/kds" ""
endlocal
