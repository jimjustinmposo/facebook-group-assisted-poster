@echo off
cd /d "%~dp0"

start cmd /k "npm.cmd install && npm.cmd start"

timeout /t 2 /nobreak >nul

start "" http://localhost:3000
