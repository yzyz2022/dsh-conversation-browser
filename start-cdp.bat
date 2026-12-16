@echo off
setlocal EnableExtensions
title DSH CDP Chrome

rem ============================================================================
rem  start-cdp.bat - start a Chrome that exposes CDP on 127.0.0.1:<port>.
rem  Legacy mode also opens the *authenticated* DSH web GUI in it.
rem  With DSH_CDP_DEDICATED=1 it starts a conversation's own browser instead:
rem  no reuse of existing browsers, a free port chosen for this launch, no DSH
rem  GUI, and the initial marker tab that identifies this conversation's browser.
rem
rem  The port is chosen at launch. Windows reserved ranges (Hyper-V / WSL /
rem  Docker) move between reboots and swallow once-working ports, so the port
rem  that worked last time is recorded in <profile>\cdp-port.txt and re-tried;
rem  when it no longer answers, a port this machine can really bind is picked.
rem
rem  The browser is started with the flags that stop Chrome from clamping the
rem  timers of hidden tabs (an off-screen window, and every background tab, is
rem  hidden: without them a 200ms wait really takes ~1s, and ~1/min after a few
rem  minutes). A running browser that lacks them is restarted on reuse.
rem
rem  Usage:
rem    start-cdp.bat                          auto: find the DSH port, inject auth, open GUI off-screen
rem    start-cdp.bat --activate               open the GUI and bring the Chrome window back on-screen
rem    start-cdp.bat "http://127.0.0.1:7196/?token=xx"  open exactly this URL (token mode)
rem    start-cdp.bat "https://example.com"     open any URL in the CDP browser
rem
rem  Env overrides:
rem    DSH_CDP_PORT=<n>           pin the CDP port (skips the picker)
rem    DSH_CDP_PROFILE=<dir>      dedicated Chrome profile (default %LOCALAPPDATA%\dsh-cdp-chrome)
rem    DSH_CDP_DEDICATED=1        conversation browser: no reuse, free-port picker, no GUI
rem    DSH_CDP_PORT_CANDIDATES=a,b dedicated-mode free-port candidates
rem    DSH_CDP_START_URL=<url>    initial page instead of about:blank
rem    DSH_CDP_NO_MINT=1          never read the local credential secret (use the token URL instead)
rem    DSH_CDP_NO_RESTART=1       reuse a running browser even if it lacks the anti-throttle flags
rem ============================================================================

rem ---- config ---------------------------------------------------------------
set "PROFILE=%LOCALAPPDATA%\dsh-cdp-chrome"
if defined DSH_CDP_PROFILE set "PROFILE=%DSH_CDP_PROFILE%"
set "PORT_FILE=%PROFILE%\cdp-port.txt"
set "CANDS=7311 7312 5281 5290 5300 5400 6000 7000"
set "CANDLIST=7311,7312,5281,5290,5300,5400,6000,7000"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"

set "CHROME="
for %%p in (
  "%ProgramFiles%\Google\Chrome\Application\chrome.exe"
  "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
  "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
) do if not defined CHROME if exist "%%~p" set "CHROME=%%~p"

set "NODE="
where node >nul 2>nul && set "NODE=node"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined CHROME goto :no_chrome
if not defined NODE goto :no_node

rem ---- 0) decide the CDP port ------------------------------------------------
set "CDP_PORT="
if defined DSH_CDP_PORT set "CDP_PORT=%DSH_CDP_PORT%"
if defined CDP_PORT goto :port_decided
if defined DSH_CDP_DEDICATED goto :pick_dedicated
if exist "%PORT_FILE%" for /f "usebackq delims=" %%p in ("%PORT_FILE%") do call :try_reuse %%p
for %%p in (%CANDS%) do call :try_reuse %%p
for /f "usebackq delims=" %%p in (`"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0dsh-cdp-pick-port.ps1" -Candidates "%CANDLIST%" 2^>nul`) do set "CDP_PORT=%%p"
if not defined CDP_PORT set "CDP_PORT=7311"
goto :port_decided

:pick_dedicated
set "PICK_CANDS=%CANDLIST%"
if defined DSH_CDP_PORT_CANDIDATES set "PICK_CANDS=%DSH_CDP_PORT_CANDIDATES%"
for /f "usebackq delims=" %%p in (`"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0dsh-cdp-pick-port.ps1" -Candidates "%PICK_CANDS%" 2^>nul`) do set "CDP_PORT=%%p"
if not defined CDP_PORT goto :no_free_port

:port_decided
echo [i] CDP port: %CDP_PORT%
if defined DSH_CDP_DEDICATED goto :kill_then_launch

rem ---- 1) reuse a browser that already answers on the CDP port --------------
call :probe
if not "%CODE%"=="200" goto :kill_then_launch
echo [i] reusing CDP browser on 127.0.0.1:%CDP_PORT%
> "%PORT_FILE%" echo %CDP_PORT%
rem A browser launched before these flags existed still clamps the timers of
rem every hidden tab to ~1s (and to ~1/min after a few minutes), which turns an
rem agent's 200ms wait into a minute. Reuse is only safe when the flags are there.
call :throttle_flags
if not "%FLAGS%"=="0" goto :open_gui
if defined DSH_CDP_NO_RESTART (
  echo [warn] that browser runs without the anti-throttling flags, so hidden-tab
  echo        timers stay clamped ^(DSH_CDP_NO_RESTART is set^).
  goto :open_gui
)
echo [i] that browser was started WITHOUT the anti-throttling flags, so hidden
echo     tabs clamp their timers ^(~1s, later ~1/min^) and browser waits crawl.
echo     Restarting the debug browser; set DSH_CDP_NO_RESTART=1 to keep it.

:kill_then_launch
rem Chrome hands a second launch to the instance that already owns the profile,
rem and that hand-off DROPS --remote-debugging-port. A leftover debug Chrome
rem that does not answer on the port therefore has to be closed first.
call :kill_stale

echo [i] starting Chrome with CDP on 127.0.0.1:%CDP_PORT%
echo     profile: %PROFILE%
set "START_URL=about:blank"
if defined DSH_CDP_START_URL set "START_URL=%DSH_CDP_START_URL%"
if not exist "%PROFILE%" mkdir "%PROFILE%" >nul 2>nul
start "" "%CHROME%" --remote-debugging-port=%CDP_PORT% --remote-allow-origins=* --user-data-dir="%PROFILE%" --no-first-run --no-default-browser-check --disable-search-engine-choice-screen --window-size=1440,960 --window-position=-16384,-16384 --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-features=CalculateNativeWinOcclusion "%START_URL%"

call :wait_ready 24
if not "%CODE%"=="200" goto :port_dead
> "%PORT_FILE%" echo %CDP_PORT%

:open_gui
rem ---- 2) open the authenticated GUI ----------------------------------------
if defined DSH_CDP_DEDICATED goto :dedicated_done
"%NODE%" "%~dp0dsh-cdp-open.mjs" --cdp-port %CDP_PORT% --offscreen %*
if errorlevel 1 (
  echo.
  echo [x] automatic open failed.
  echo     Fallback: copy a login link from DSH Settings -^> Remote connection, or the
  echo               ?token=... URL printed by dsh web, and run
  echo       start-cdp.bat "http://127.0.0.1:^<port^>/?token=^<...^>"
  echo.
  pause
)
endlocal & exit /b 0

:dedicated_done
echo [ok] dedicated CDP browser ready on 127.0.0.1:%CDP_PORT% ^(profile: %PROFILE%^)
endlocal & exit /b 0

:no_free_port
echo.
echo [x] no free CDP port was found for this browser.
echo     Free a port in the configured range, or pass DSH_CDP_PORT explicitly.
echo.
endlocal & exit /b 1

:port_dead
echo.
echo [x] Chrome started, but 127.0.0.1:%CDP_PORT% never answered.
echo     Usual cause: this port sits inside a range Windows has reserved, so the
echo     browser cannot bind it and runs with no debug port at all.
echo     Check with:   netsh int ipv4 show excludedportrange protocol=tcp
echo     Pick a free port, e.g.:
echo       set DSH_CDP_PORT=5290 ^& start-cdp.bat
echo.
netsh int ipv4 show excludedportrange protocol=tcp
echo.
pause
endlocal & exit /b 1

rem ---- subroutines ----------------------------------------------------------
:probe
set "CODE="
for /f %%c in ('curl.exe -m 2 -s -o NUL -w "%%{http_code}" "http://127.0.0.1:%CDP_PORT%/json/version" 2^>nul') do set "CODE=%%c"
goto :eof

:try_reuse
if defined CDP_PORT goto :eof
set "CDP_PORT=%~1"
call :probe
if "%CODE%"=="200" goto :eof
set "CDP_PORT="
goto :eof

:wait_ready
set /a KB_TRIES=%~1
:wait_loop
call :probe
if "%CODE%"=="200" goto :eof
set /a KB_TRIES-=1
if %KB_TRIES% leq 0 goto :eof
ping -n 2 127.0.0.1 >nul
goto :wait_loop

:kill_stale
set "STALE=0"
for /f "usebackq delims=" %%n in (`"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0dsh-cdp-stale.ps1" -Profile "%PROFILE%" 2^>nul`) do set "STALE=%%n"
if "%STALE%"=="0" goto :eof
echo [i] closing %STALE% leftover debug Chrome process^(es^) that held the profile
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0dsh-cdp-stale.ps1" -Profile "%PROFILE%" -Kill >nul 2>nul
ping -n 3 127.0.0.1 >nul
goto :eof

rem 1 = flags present, 0 = browser answers without them, 2 = cannot tell
:throttle_flags
set "FLAGS=2"
for /f "usebackq delims=" %%f in (`"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0dsh-cdp-flags.ps1" -Port %CDP_PORT% 2^>nul`) do set "FLAGS=%%f"
set "FLAGS=%FLAGS: =%"
goto :eof

:no_chrome
echo [x] chrome.exe not found. Install Chrome or edit the CHROME paths in this script.
endlocal & exit /b 1

:no_node
echo [x] node.exe not found ^(needed to inject the auth cookie^).
echo     Install Node.js, or run with an explicit token URL: start-cdp.bat "http://127.0.0.1:^<port^>/?token=^<...^>"
endlocal & exit /b 1
