@echo off
rem Opens the Cashier Display (payment confirmation before the kitchen).
setlocal
set "PORT=3210"
if not "%KIOSK_PORT%"=="" set "PORT=%KIOSK_PORT%"
call "%~dp0scripts\open-page.cmd" "%PORT%" "/cashier" ""
endlocal
