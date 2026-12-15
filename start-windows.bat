@echo off
rem CraftDock lokal starten (Windows). Beenden mit Strg+C – Server werden sauber gestoppt.
title CraftDock
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 20+ wird benoetigt: https://nodejs.org & pause & exit /b 1)
if not exist node_modules (echo Installiere Abhaengigkeiten ... & call npm install --omit=dev || (pause & exit /b 1))
if "%PORT%"=="" set PORT=8080
start "" http://localhost:%PORT%
node src\index.js
pause
