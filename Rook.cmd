@echo off
setlocal
chcp 65001 >nul
title Rook
set "ROOK_NODE=%~dp0runtime\node.exe"
if not exist "%ROOK_NODE%" set "ROOK_NODE=%LOCALAPPDATA%\Programs\node-v26.13.1-win-x64\node.exe"
"%ROOK_NODE%" "%~dp0Rook.js"
set "ROOK_EXIT=%ERRORLEVEL%"
echo.
pause
exit /b %ROOK_EXIT%
