@echo off
chcp 65001 > nul
title Estado del Agente Quant
cd /d "C:\Users\braya\AgenteDeportivo"

powershell -NoProfile -Command "$p = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*centinela_quant.js*' }; if ($p) { Write-Host '✅ El Agente Quant esta ACTIVO en segundo plano (PID: ' $p.ProcessId ')' -ForegroundColor Green } else { Write-Host '⚠️ El Agente Quant NO esta corriendo actualmente.' -ForegroundColor Red }"

echo.
echo Presiona cualquier tecla para salir...
pause > nul
