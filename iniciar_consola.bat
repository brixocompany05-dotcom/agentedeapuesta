@echo off
chcp 65001 > nul
title 🤖 AGENTE DEPORTIVO QUANT 24/7 - CONSOLA EN VIVO
cd /d "C:\Users\braya\AgenteDeportivo"

echo ==================================================================
echo  ⚽ AGENTE DEPORTIVO QUANT 24/7 (MODO CONSOLA)
echo  Monitoreo ESPN en vivo y Bot de Telegram Bidireccional
echo  Para cerrar el bot, simplemente cierra esta ventana.
echo ==================================================================

node index.js --cli
pause
