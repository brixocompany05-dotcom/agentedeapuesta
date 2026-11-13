@echo off
chcp 65001 > nul
title 🤖 AGENTE DEPORTIVO QUANT 24/7 - BOT DE TELEGRAM
cd /d "C:\Users\braya\AgenteDeportivo"

echo ==================================================================
echo  ⚽ AGENTE DEPORTIVO QUANT - BOT TELEGRAM AUTÓNOMO 24/7
echo ==================================================================
echo  Iniciando Centinela en vivo con ESPN y Telegram...
echo.

node centinela_quant.js
pause
