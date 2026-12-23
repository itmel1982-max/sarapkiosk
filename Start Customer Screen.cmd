@echo off
rem Opens the Customer Screen (second screen at the Cashier: order + amount to pay).
setlocal
set "PORT=3210"
if not "%KIOSK_PORT%"=="" set "PORT=%KIOSK_PORT%"
call "%~dp0scripts\open-page.cmd" "%PORT%" "/cashier-screen" ""
endlocal
