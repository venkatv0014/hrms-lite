@echo off
rem Starts the app and opens it in your browser.
cd /d "%~dp0"
call npm run migrate >nul
start "" http://127.0.0.1:3000
call npm start
pause
