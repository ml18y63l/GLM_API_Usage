@echo off
rem GLM Usage Panel launcher: prefer the py launcher, fall back to python.
cd /d "%~dp0"
py -3 app.py
if errorlevel 9009 (
  echo py launcher not found, trying python ...
  python app.py
)
pause
