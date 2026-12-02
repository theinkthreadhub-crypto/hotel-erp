[Setup]
AppId=HoReCaOnePrintAgent
AppName=HoReCa One Print Agent
AppVersion=0.1.0
DefaultDirName={localappdata}\HoReCaOne\PrintAgentApp
DefaultGroupName=HoReCa One
PrivilegesRequired=lowest
OutputDir=installer-output
OutputBaseFilename=HoReCaOnePrintAgentSetup
Compression=lzma2
SolidCompression=yes
CloseApplications=yes
UninstallDisplayIcon={app}\HoReCaOnePrintAgent.exe

[Tasks]
Name: startup; Description: "Start Print Agent when I sign in to Windows"; Flags: checkedonce

[Files]
Source: "dist\HoReCaOnePrintAgent.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\HoReCa One Print Agent"; Filename: "{app}\HoReCaOnePrintAgent.exe"
Name: "{userstartup}\HoReCa One Print Agent"; Filename: "{app}\HoReCaOnePrintAgent.exe"; Parameters: "--minimized"; Tasks: startup

[Run]
Filename: "{app}\HoReCaOnePrintAgent.exe"; Description: "Launch Print Agent"; Flags: nowait postinstall skipifsilent
