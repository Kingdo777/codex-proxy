Unicode true
!include "MUI2.nsh"
!include "x64.nsh"

Name "Codex Proxy"
OutFile "${OUTPUT_EXE}"
InstallDir "$LOCALAPPDATA\Programs\Codex Proxy"
InstallDirRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexProxy" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetDateSave off
AllowSkipFiles off
ManifestDPIAware true
VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey "ProductName" "Codex Proxy"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "FileDescription" "Codex Proxy Windows Installer"
VIAddVersionKey "LegalCopyright" "Codex Proxy contributors"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexProxy"
!ifdef APP_ICON
  !define MUI_ICON "${APP_ICON}"
  !define MUI_UNICON "${APP_ICON}"
!endif

!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\CodexProxy.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "Codex Proxy requires 64-bit Windows."
    Abort
  ${EndIf}
  SetRegView 64
FunctionEnd

!macro CheckUnused file
  ${If} ${FileExists} "$INSTDIR\${file}"
    ClearErrors
    FileOpen $1 "$INSTDIR\${file}" a
    ${If} ${Errors}
      MessageBox MB_ICONEXCLAMATION|MB_OK "Please close Codex Proxy before changing this installation." /SD IDOK
      SetErrorLevel 2
      Abort
    ${EndIf}
    FileClose $1
  ${EndIf}
!macroend

Section "Codex Proxy" SEC_APP
  !insertmacro CheckUnused "CodexProxy.exe"
  !insertmacro CheckUnused "runtime\node.exe"
  SetOutPath "$INSTDIR"
  File /r "${PAYLOAD}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  SetShellVarContext current
  CreateShortCut "$SMPROGRAMS\Codex Proxy.lnk" "$INSTDIR\CodexProxy.exe" "" "$INSTDIR\CodexProxy.exe"
  ExecWait '"$INSTDIR\CodexProxy.exe" --register-start-menu' $1
  ${If} $1 != 0
    DetailPrint "Could not set the Start menu shortcut identity. Codex Proxy will retry on launch."
  ${EndIf}
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "Codex Proxy"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Codex Proxy contributors"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\CodexProxy.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '$\"$INSTDIR\Uninstall.exe$\" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetRegView 64
  SetShellVarContext current
  !insertmacro CheckUnused "CodexProxy.exe"
  !insertmacro CheckUnused "runtime\node.exe"
  ${If} ${FileExists} "$INSTDIR\.codex-proxy-updates"
    ExecWait '"$INSTDIR\runtime\node.exe" "$INSTDIR\runtime\remove-updates.cjs"' $1
    ${If} $1 != 0
      MessageBox MB_ICONEXCLAMATION|MB_OK "Please close Codex Proxy and run the uninstaller again." /SD IDOK
      SetErrorLevel 2
      Abort
    ${EndIf}
  ${EndIf}
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $0 == "$INSTDIR"
    Delete "$SMPROGRAMS\Codex Proxy.lnk"
    DeleteRegKey HKCU "${UNINSTALL_KEY}"
  ${EndIf}
  ; Delete exactly the shipped files. Other files in a custom directory belong to the user.
  !include "${UNINSTALL_FILES}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
