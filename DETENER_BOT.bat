@echo off
chcp 65001 > nul
title Detener Agente Quant
cd /d "C:\Users\braya\AgenteDeportivo"

echo Deteniendo instancias activas del Agente Deportivo Quant...
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*centinela_quant.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" 2>nul

echo.
echo ✅ Agente detenido con exito.
timeout /t 3
