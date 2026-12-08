@echo off
rem Windows DSH atallitas 0.2.2-re — kattints ra vagy futtasd:
rem   apply-0.2.2.cmd            (vegrehajtas)
rem   apply-0.2.2.cmd -DryRun    (csak kiirja, mit tenne)
setlocal
cd /d "%~dp0.."
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0apply-0.2.2.ps1" %*
set RC=%ERRORLEVEL%
echo.
echo === apply-0.2.2 vege, exit=%RC% ===
echo Naplo: state\apply-0.2.2.log
pause
exit /b %RC%
