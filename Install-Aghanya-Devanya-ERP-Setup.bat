@echo off
title Setu POS - Windows Setup Installer
color 0b

echo ======================================================================
echo       AGHANYA DEVANYA ENTERPRISES - HOTEL ERP SETUP INSTALLER
echo ======================================================================
echo.
echo Installing Setu - Restaurant and Hotel POS to your PC...
echo.

set SCRIPT_DIR=%~dp0
set INSTALL_DIR=%LOCALAPPDATA%\Programs\AghanyaDevanyaERP
set SHORTCUT_NAME=Setu POS
set DESKTOP_DIR=%USERPROFILE%\Desktop
set STARTMENU_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Setu POS

if not exist "%SCRIPT_DIR%Aghanya-Devanya-Hotel-ERP.exe" goto noexe

echo [1/4] Creating installation directory at:
echo       "%INSTALL_DIR%"
if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"
if not exist "%STARTMENU_DIR%" mkdir "%STARTMENU_DIR%"

echo [2/4] Copying executable files...
copy /Y "%SCRIPT_DIR%Aghanya-Devanya-Hotel-ERP.exe" "%INSTALL_DIR%\" >nul
if errorlevel 1 goto copyfail
rem Files from a download / WhatsApp / ZIP carry a "blocked" mark that stops them from opening
powershell -NoProfile -Command "Get-ChildItem -LiteralPath '%INSTALL_DIR%' | Unblock-File" >nul 2>&1
copy /Y "%SCRIPT_DIR%hotel_erp.html" "%INSTALL_DIR%\" >nul
copy /Y "%SCRIPT_DIR%manifest.json" "%INSTALL_DIR%\" >nul
copy /Y "%SCRIPT_DIR%sw.js" "%INSTALL_DIR%\" >nul
copy /Y "%SCRIPT_DIR%icon-192.png" "%INSTALL_DIR%\" >nul
copy /Y "%SCRIPT_DIR%icon-512.png" "%INSTALL_DIR%\" >nul
copy /Y "%SCRIPT_DIR%favicon.ico" "%INSTALL_DIR%\" >nul
copy /Y "%SCRIPT_DIR%horeca-icon-dark.png" "%INSTALL_DIR%\" >nul
copy /Y "%SCRIPT_DIR%horeca-icon-trans.png" "%INSTALL_DIR%\" >nul
copy /Y "%SCRIPT_DIR%horeca-logo-dark.png" "%INSTALL_DIR%\" >nul
copy /Y "%SCRIPT_DIR%horeca-logo-full.png" "%INSTALL_DIR%\" >nul
if exist "%SCRIPT_DIR%food" xcopy /E /I /Y "%SCRIPT_DIR%food" "%INSTALL_DIR%\food" >nul
if exist "%SCRIPT_DIR%Foodpiolet_Real_Food_Images" xcopy /E /I /Y "%SCRIPT_DIR%Foodpiolet_Real_Food_Images" "%INSTALL_DIR%\Foodpiolet_Real_Food_Images" >nul

echo [3/4] Creating Desktop and Start Menu Shortcuts...
set VBS_FILE=%TEMP%\CreateErpShortcuts.vbs

echo Set oWS = WScript.CreateObject("WScript.Shell") > "%VBS_FILE%"

rem Desktop Shortcut
echo sDeskLink = "%DESKTOP_DIR%\%SHORTCUT_NAME%.lnk" >> "%VBS_FILE%"
echo Set oDeskLink = oWS.CreateShortcut(sDeskLink) >> "%VBS_FILE%"
echo oDeskLink.TargetPath = "%INSTALL_DIR%\Aghanya-Devanya-Hotel-ERP.exe" >> "%VBS_FILE%"
echo oDeskLink.WorkingDirectory = "%INSTALL_DIR%" >> "%VBS_FILE%"
echo oDeskLink.Description = "Setu - Restaurant and Hotel POS (Aghanya Devanya Enterprises)" >> "%VBS_FILE%"
if exist "%INSTALL_DIR%\favicon.ico" (
    echo oDeskLink.IconLocation = "%INSTALL_DIR%\favicon.ico,0" >> "%VBS_FILE%"
)
echo oDeskLink.Save >> "%VBS_FILE%"

rem Start Menu Shortcut
echo sStartLink = "%STARTMENU_DIR%\%SHORTCUT_NAME%.lnk" >> "%VBS_FILE%"
echo Set oStartLink = oWS.CreateShortcut(sStartLink) >> "%VBS_FILE%"
echo oStartLink.TargetPath = "%INSTALL_DIR%\Aghanya-Devanya-Hotel-ERP.exe" >> "%VBS_FILE%"
echo oStartLink.WorkingDirectory = "%INSTALL_DIR%" >> "%VBS_FILE%"
echo oStartLink.Description = "Setu - Restaurant and Hotel POS (Aghanya Devanya Enterprises)" >> "%VBS_FILE%"
if exist "%INSTALL_DIR%\favicon.ico" (
    echo oStartLink.IconLocation = "%INSTALL_DIR%\favicon.ico,0" >> "%VBS_FILE%"
)
echo oStartLink.Save >> "%VBS_FILE%"

cscript //nologo "%VBS_FILE%"
del "%VBS_FILE%"

echo [4/4] Installation Complete!
echo.
echo ======================================================================
echo    SUCCESS: Setu POS has been installed on your PC!
echo.
echo    - Desktop Shortcut created: "%SHORTCUT_NAME%"
echo    - Start Menu entry created: Programs ^> Setu POS
echo    - Standalone Executable: "%INSTALL_DIR%\Aghanya-Devanya-Hotel-ERP.exe"
echo ======================================================================
echo.
set /p LAUNCH="Kya aap abhi software start karna chahte hain? (Y/N): "
if /i "%LAUNCH%"=="Y" (
    start "" "%INSTALL_DIR%\Aghanya-Devanya-Hotel-ERP.exe"
)
pause
exit /b 0

:noexe
echo [ERROR] Aghanya-Devanya-Hotel-ERP.exe is folder mein nahi mili:
echo         "%SCRIPT_DIR%"
echo.
echo  - GitHub ZIP mein EXE nahi hoti. Vendor se EXE lein,
echo    ya Python wale PC par Build-New-EXE.bat chalayein.
echo  - ZIP ho to pehle "Extract All" karein, phir ye file chalayein.
echo  - Antivirus ne EXE hata di ho to use Allow / Restore karein.
echo.
pause
exit /b 1

:copyfail
echo [ERROR] EXE copy nahi hui. Setu chal raha ho to band karein,
echo         antivirus check karein, phir dobara chalayein.
echo.
pause
exit /b 1
