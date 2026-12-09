@echo off
rem One-time setup: installs dependencies and creates the database.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 22 or newer is required. Download it from https://nodejs.org & pause & exit /b 1)
if not exist .env copy .env.example .env >nul
call npm ci --ignore-scripts || (echo Install failed. & pause & exit /b 1)
call npm rebuild better-sqlite3
call npm run migrate || (echo Database setup failed. & pause & exit /b 1)
echo.
echo Setup complete. Double-click start.bat to run the app.
pause
