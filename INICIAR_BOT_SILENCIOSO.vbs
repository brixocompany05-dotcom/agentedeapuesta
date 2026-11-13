Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "C:\Users\braya\AgenteDeportivo"
WshShell.Run "node centinela_quant.js", 0, False
Set WshShell = Nothing
