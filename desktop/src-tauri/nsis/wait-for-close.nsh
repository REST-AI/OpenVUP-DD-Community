!macroundef CheckIfAppIsRunning
!macro CheckIfAppIsRunning executablePath productName
  ${If} ${FileExists} "${executablePath}"
    Push $5
    StrCpy $5 0
    ${Do}
      !insertmacro RestartManager_StartSession $RestartManagerSession
      ${If} $RestartManagerSession == ""
        SetErrorLevel 2
        Abort "Unable to check whether ${productName} is running."
      ${EndIf}
      !insertmacro RestartManager_RegisterFile $RestartManagerSession "${executablePath}"
      ${If} $0 = 0
        System::Call 'RSTRTMGR::RmGetList(p $RestartManagerSession, *i .r1, *i .r2, p 0, *i .r3) i .r0'
      ${EndIf}
      StrCpy $4 $0
      !insertmacro RestartManager_EndSession $RestartManagerSession
      ${If} $4 = 0
        ${ExitDo}
      ${EndIf}
      ; The in-app updater launches NSIS immediately before the current process exits.
      ${If} $4 != 234
      ${OrIf} $UpdateMode != 1
      ${OrIf} $5 >= 20
        SetErrorLevel 2
        Abort "Close ${productName} and try again."
      ${EndIf}
      Sleep 250
      IntOp $5 $5 + 1
    ${Loop}
    Pop $5
  ${EndIf}
!macroend
