@echo off
setlocal EnableExtensions
set "PROJECT_DIR=%~dp0"
set "PID_FILE=%PROJECT_DIR%.domino.pid"
set "PORT_FILE=%PROJECT_DIR%.domino.port"

set "SERVICE_PID=0"
if exist "%PID_FILE%" set /p "SERVICE_PID=" < "%PID_FILE%"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$processIds = @(); foreach ($port in 3000..3005) { $listeners = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue; foreach ($listener in $listeners) { $isDomino = $false; try { $content = (Invoke-WebRequest -Uri ('http://127.0.0.1:' + $port + '/') -UseBasicParsing -TimeoutSec 1).Content; $isDomino = $content -match 'DOMINO DEL BARRIO' } catch { }; if ($isDomino) { $processIds += $listener.OwningProcess } } }; $processIds = @($processIds | Sort-Object -Unique); if ($processIds.Count -eq 0) { Write-Output 'No se encontraron servicios Domino en 3000-3005.' } else { foreach ($processId in $processIds) { taskkill.exe /PID $processId /T /F | Out-Null; if ($LASTEXITCODE -eq 0) { Write-Output ('Servicio Domino detenido, PID ' + $processId) } else { Write-Output ('No se pudo detener el PID ' + $processId) } } }"
if errorlevel 1 (
  echo No se pudo consultar los puertos 3000-3005.
  exit /b 1
)

del "%PID_FILE%" "%PORT_FILE%" >nul 2>&1
endlocal