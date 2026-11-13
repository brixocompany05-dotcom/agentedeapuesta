@echo off
chcp 65001 > nul
title Crear Accesos Directos en el Escritorio
cd /d "C:\Users\braya\AgenteDeportivo"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
"$wsh = New-Object -ComObject WScript.Shell; ^
$desktop = [System.Environment]::GetFolderPath('Desktop'); ^
$sc1 = $wsh.CreateShortcut($desktop + '\Iniciar Agente Quant (Segundo Plano).lnk'); ^
$sc1.TargetPath = 'C:\Users\braya\AgenteDeportivo\INICIAR_BOT_SILENCIOSO.vbs'; ^
$sc1.WorkingDirectory = 'C:\Users\braya\AgenteDeportivo'; ^
$sc1.IconLocation = 'shell32.dll,44'; ^
$sc1.Save(); ^
$sc2 = $wsh.CreateShortcut($desktop + '\Iniciar Agente Quant (Ver Consola).lnk'); ^
$sc2.TargetPath = 'C:\Users\braya\AgenteDeportivo\iniciar_consola.bat'; ^
$sc2.WorkingDirectory = 'C:\Users\braya\AgenteDeportivo'; ^
$sc2.IconLocation = 'cmd.exe,0'; ^
$sc2.Save(); ^
$sc3 = $wsh.CreateShortcut($desktop + '\Detener Agente Quant.lnk'); ^
$sc3.TargetPath = 'C:\Users\braya\AgenteDeportivo\DETENER_BOT.bat'; ^
$sc3.WorkingDirectory = 'C:\Users\braya\AgenteDeportivo'; ^
$sc3.IconLocation = 'shell32.dll,27'; ^
$sc3.Save(); ^
Write-Host 'Accesos directos creados exitosamente en el Escritorio:' -ForegroundColor Green; ^
Write-Host '  1. Iniciar Agente Quant (Segundo Plano)' -ForegroundColor Cyan; ^
Write-Host '  2. Iniciar Agente Quant (Ver Consola)' -ForegroundColor Cyan; ^
Write-Host '  3. Detener Agente Quant' -ForegroundColor Cyan;"

echo.
pause
