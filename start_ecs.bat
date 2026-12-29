@echo off
chcp 65001 >nul
title ELECTRIC CITY - Electron Desktop Exhibition Control System (ECS)
cd /d "%~dp0"

if not exist "node_modules\.bin\electron.cmd" (
  echo [1/2] Installing Electron framework for first-time run...
  call npm.cmd install
)

echo ==================================================================
echo   Launching ELECTRIC CITY ECS — Electron Desktop Application...
echo   ^(Local Tablet Wi-Fi Companion Server also active on Port 4300^)
echo ==================================================================
set ELECTRON_RUN_AS_NODE=
start "" "node_modules\.bin\electron.cmd" .
