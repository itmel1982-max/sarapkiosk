@echo off
rem Opens the Queue Display for a second monitor / TV (press F11 in the browser).
setlocal
set "PORT=3210"
if not "%KIOSK_PORT%"=="" set "PORT=%KIOSK_PORT%"
call "%~dp0scripts\open-page.cmd" "%PORT%" "/display" ""
endlocal
