Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"
Name "AgentDrive - WinFsp"
OutFile "${OUTPUT_FILE}"
RequestExecutionLevel user
Icon "${ICON_FILE}"
AutoCloseWindow true
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

Var logDir
Var prefix
Var summary
Var result
Var detail
Var ui

LangString Cancelled ${LANG_ENGLISH} "Installation was cancelled. Retry from Start > AgentDrive > Install WinFsp when ready."
LangString Cancelled ${LANG_SIMPCHINESE} "安装已取消。需要挂载时，可在开始菜单的 AgentDrive 文件夹中选择 Install WinFsp 重试。"
LangString Busy ${LANG_ENGLISH} "Another installation is running. Wait for it to finish and retry."
LangString Busy ${LANG_SIMPCHINESE} "Windows 正在安装其他程序。请等待安装完成后重试。"
LangString Denied ${LANG_ENGLISH} "Windows policy blocked the installation. Contact your administrator."
LangString Denied ${LANG_SIMPCHINESE} "Windows 策略阻止了安装。请联系管理员。"
LangString Failed ${LANG_ENGLISH} "WinFsp installation failed. Share the error code and the logs for this attempt with support."
LangString Failed ${LANG_SIMPCHINESE} "WinFsp 安装失败。请将错误码和本次安装日志提供给技术支持。"
LangString Missing ${LANG_ENGLISH} "The bundled winfsp.msi is missing. Reinstall AgentDrive and retry."
LangString Missing ${LANG_SIMPCHINESE} "安装包中的 winfsp.msi 缺失。请重新安装 AgentDrive 后重试。"
LangString LaunchFailed ${LANG_ENGLISH} "Windows Installer could not start. Check that the Windows Installer service is available."
LangString LaunchFailed ${LANG_SIMPCHINESE} "无法启动 Windows Installer。请检查 Windows Installer 服务是否可用。"
LangString Restart ${LANG_ENGLISH} "WinFsp installed successfully. Restart Windows to finish enabling branch mounts."
LangString Restart ${LANG_SIMPCHINESE} "WinFsp 已安装。请重启 Windows 以启用分支挂载。"
LangString LogFailed ${LANG_ENGLISH} "Cannot create the installation log. Check available space and write access to:"
LangString LogFailed ${LANG_SIMPCHINESE} "无法创建安装日志。请检查可用空间和以下目录的写入权限。"

Section
  SetShellVarContext current
  StrCpy $logDir "$LOCALAPPDATA\AgentDrive\logs\winfsp"
  CreateDirectory "$logDir"
  ${GetTime} "" "L" $0 $1 $2 $3 $4 $5 $6
  System::Call 'kernel32::GetCurrentProcessId() i.r7'
  StrCpy $prefix "$logDir\winfsp-$2$1$0-$4$5$6-$7"
  ClearErrors
  FileOpen $summary "$prefix.log" w
  IfErrors logFailed
  FileWriteUTF16LE /BOM $summary "AgentDrive ${VERSION} / WinFsp$\r$\nMSI: $EXEDIR\winfsp.msi$\r$\n"
  IfFileExists "$EXEDIR\winfsp.msi" install
  StrCpy $result 2
  StrCpy $detail "$(Missing)"
  Goto finish

  install:
    StrCpy $ui ""
    IfSilent 0 +2
    StrCpy $ui "/qn"
    FileWriteUTF16LE $summary "Starting Windows Installer. MSI log: $prefix.msi.log$\r$\n"
    ClearErrors
    ; Full MSI UI lets Windows Installer request elevation for this per-machine driver.
    ExecWait '"$SYSDIR\msiexec.exe" /i "$EXEDIR\winfsp.msi" $ui /norestart /L*V "$prefix.msi.log"' $result
    IfErrors launchFailed
    StrCpy $detail "$(Failed)"
    ${If} $result == 1602
    ${OrIf} $result == 1223
      StrCpy $detail "$(Cancelled)"
    ${ElseIf} $result == 1618
      StrCpy $detail "$(Busy)"
    ${ElseIf} $result == 1625
      StrCpy $detail "$(Denied)"
    ${ElseIf} $result == 3010
    ${OrIf} $result == 1641
      StrCpy $detail "$(Restart)"
    ${ElseIf} $result == 0
      StrCpy $detail ""
    ${EndIf}
    Goto finish

  launchFailed:
    StrCpy $result 1601
    StrCpy $detail "$(LaunchFailed)"
  finish:
    FileWriteUTF16LE $summary "Result: $result$\r$\n$detail$\r$\n"
    FileClose $summary
    StrCmp $detail "" done
    MessageBox MB_OK|MB_ICONINFORMATION "$detail$\r$\n$\r$\nCode: $result$\r$\n$prefix.log" /SD IDOK
  done:
    SetErrorLevel $result
    Goto end

  logFailed:
    MessageBox MB_OK|MB_ICONSTOP "$(LogFailed)$\r$\n$logDir" /SD IDOK
    SetErrorLevel 1622
  end:
SectionEnd
