@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo outfold requires Node.js ^>= 18 ^(https://nodejs.org^)
  pause
  exit /b 1
)
node "%~dp0bin\outfold.mjs" %*
if errorlevel 1 pause
endlocal
