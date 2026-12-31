; ─── build/installer.nsh ──────────────────────────────────────────────────────
; Additions to the NSIS installer that electron-builder generates
; (package.json, build.nsis.include).
;
; ClipCanvas registers itself to start with Windows (main.js, applyAutoStart):
; a value named "ClipCanvas" under the current user's Run key, pointing at the
; installed executable. Windows does not remove it with the program, so without
; this an uninstalled ClipCanvas would still be launched -- and fail -- at every
; sign-in.
;
; Only a real uninstall removes it. An update runs the old version's
; uninstaller too (with --updated), and the entry must survive that. The value
; is removed only when it starts this installation's executable, whatever comes
; after that, so a ClipCanvas started from somewhere else (a development
; checkout, another install) keeps its own.
; Windows' Task Manager keeps an enabled/disabled flag for the entry under
; StartupApproved; it goes with it.
; ─────────────────────────────────────────────────────────────────────────────

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipCanvas"
    ; As written by app.setLoginItemSettings: the path, quoted when it has a
    ; space, then the arguments.
    StrLen $1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    StrCpy $2 $0 $1
    StrCpy $3 $0 $1 1
    ${if} $2 == "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${orIf} $3 == "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipCanvas"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "ClipCanvas"
    ${endIf}
  ${endIf}
!macroend
