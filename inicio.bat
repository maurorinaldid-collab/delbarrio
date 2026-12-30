@echo off
setlocal EnableExtensions EnableDelayedExpansion
set "PROJECT_DIR=%~dp0"
set "PID_FILE=%PROJECT_DIR%.domino.pid"
set "PORT_FILE=%PROJECT_DIR%.domino.port"

where node >nul 2>&1
if errorlevel 1 (
  echo No se encontro Node.js. Instala Node.js y vuelve a intentarlo.
  pause
  exit /b 1
)

if not exist "%PROJECT_DIR%server\node_modules\ws" (
  echo Faltan dependencias del servidor. Ejecuta npm install en la carpeta server.
  pause
  exit /b 1
)

if exist "%PID_FILE%" (
  set /p "SERVICE_PID=" < "%PID_FILE%"
  if exist "%PORT_FILE%" set /p "PORT=" < "%PORT_FILE%"
  if defined PORT (
    netstat -ano | findstr /R /C:":!PORT! .*LISTENING .*!SERVICE_PID!" >nul
    if not errorlevel 1 (
      echo Domino ya esta activo en el puerto !PORT!.
      goto :show_urls
    )
  )
  del "%PID_FILE%" "%PORT_FILE%" >nul 2>&1
)

set "PORT=3001"
:find_port
netstat -ano | findstr /R /C:":!PORT! .*LISTENING" >nul
if not errorlevel 1 (
  set /a PORT+=1
  if !PORT! GTR 65535 (
    echo No se encontro un puerto disponible.
    pause
    exit /b 1
  )
  goto :find_port
)

for /f "usebackq delims=" %%P in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$env:PORT='!PORT!'; $process = Start-Process -FilePath 'node' -ArgumentList 'index.js' -WorkingDirectory '%PROJECT_DIR%server' -PassThru -WindowStyle Hidden; $process.Id"`) do set "SERVICE_PID=%%P"
if not defined SERVICE_PID (
  echo No se pudo iniciar el servidor.
  pause
  exit /b 1
)

set "PORT=!PORT!"
>"%PID_FILE%" echo !SERVICE_PID!
>"%PORT_FILE%" echo !PORT!
echo Domino esta cargado en el puerto !PORT!.

:show_urls
for /f "usebackq delims=" %%I in (`powershell -NoProfile -Command "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.InterfaceAlias -notmatch 'vEthernet|VirtualBox|VMware' } | Sort-Object @{Expression={if ($_.IPAddress -match '^192\.168\.') {0} elseif ($_.IPAddress -match '^10\.') {1} else {2}}} | Select-Object -First 1 -ExpandProperty IPAddress"`) do set "LAN_IP=%%I"
if defined LAN_IP echo Para compartir en tu red: http://!LAN_IP!:!PORT!/

:open_game
echo Abriendo http://localhost:!PORT!
start "" "http://localhost:!PORT!"
endlocal