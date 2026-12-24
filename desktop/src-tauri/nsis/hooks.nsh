!macro NSIS_HOOK_PREINSTALL
  ; The bundled process macro is defined after the hooks file is loaded.
  ; Replace it before the install/uninstall sections expand it.
  !include "${TAURIDIR}\nsis\wait-for-close.nsh"
!macroend
