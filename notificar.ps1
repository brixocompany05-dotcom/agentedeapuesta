param(
    [string]$Titulo = "Agente Deportivo",
    [string]$Mensaje = "Alerta en vivo"
)
Add-Type -AssemblyName System.Windows.Forms
$balloon = New-Object System.Windows.Forms.NotifyIcon
$balloon.Icon = [System.Drawing.SystemIcons]::Information
$balloon.BalloonTipTitle = $Titulo
$balloon.BalloonTipText = $Mensaje
$balloon.Visible = $true
$balloon.ShowBalloonTip(3000)
Start-Sleep -Milliseconds 3200
$balloon.Dispose()
