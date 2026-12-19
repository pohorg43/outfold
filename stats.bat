@echo off
setlocal
node "%~dp0bin\outfold.mjs" stats %*
if "%*"=="" pause
endlocal
