Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"

Name "AgentDrive"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\AgentDrive"
RequestExecutionLevel user
SetCompressor lzma
!define MUI_ICON "${ICON_FILE}"
!define MUI_UNICON "${ICON_FILE}"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\AgentDrive"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "AgentDrive"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "AgentDrive Setup"
VIAddVersionKey "LegalCopyright" "OpenCSG"

!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\app\AgentDrive.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString DriverPrompt ${LANG_ENGLISH} "Branch mounts need WinFsp. Install the included driver now? Windows will ask for administrator permission. You can also choose Install WinFsp in the AgentDrive Start menu folder later."
LangString DriverPrompt ${LANG_SIMPCHINESE} "挂载分支需要 WinFsp。现在安装随附的驱动吗？Windows 会请求管理员授权。也可以稍后在开始菜单的 AgentDrive 文件夹中选择 Install WinFsp。"
LangString DriverFailed ${LANG_ENGLISH} "WinFsp installation did not finish. You can retry from the AgentDrive Start menu folder."
LangString DriverFailed ${LANG_SIMPCHINESE} "WinFsp 安装未完成。可以在开始菜单的 AgentDrive 文件夹中重新安装。"
LangString NeedX64 ${LANG_ENGLISH} "AgentDrive requires a 64-bit Windows installation that runs x64 applications."
LangString NeedX64 ${LANG_SIMPCHINESE} "AgentDrive 需要能够运行 x64 应用的 64 位 Windows 系统。"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "$(NeedX64)" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Section
  SetShellVarContext current
  SetOutPath "$INSTDIR\app"
  File /r "${APP_SOURCE}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\AgentDrive"
  CreateShortcut "$SMPROGRAMS\AgentDrive\AgentDrive.lnk" "$INSTDIR\app\AgentDrive.exe"
  CreateShortcut "$SMPROGRAMS\AgentDrive\Install WinFsp.lnk" "$SYSDIR\msiexec.exe" '/i "$INSTDIR\app\resources\backend\drivers\winfsp.msi"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "AgentDrive"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "OpenCSG"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\app\AgentDrive.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1

  IfSilent done
  ReadRegStr $0 HKLM32 "SOFTWARE\WinFsp" "InstallDir"
  StrCmp $0 "" offer
  IfFileExists "$0\bin\winfsp-x64.dll" done
  offer:
    MessageBox MB_YESNO|MB_ICONQUESTION "$(DriverPrompt)" IDNO done
    ClearErrors
    ExecShellWait "runas" "$SYSDIR\msiexec.exe" '/i "$INSTDIR\app\resources\backend\drivers\winfsp.msi" /passive /norestart' SW_SHOWNORMAL $0
    IfErrors incomplete
    StrCmp $0 0 done
    StrCmp $0 3010 reboot incomplete
  reboot:
    SetRebootFlag true
    Goto done
  incomplete:
    MessageBox MB_ICONINFORMATION "$(DriverFailed)"
  done:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\AgentDrive\AgentDrive.lnk"
  Delete "$SMPROGRAMS\AgentDrive\Install WinFsp.lnk"
  RMDir "$SMPROGRAMS\AgentDrive"
  RMDir /r "$INSTDIR\app"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
SectionEnd
