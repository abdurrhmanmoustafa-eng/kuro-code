; Windows caches app icons by file path, so an older icon can stick to the taskbar and shortcuts
; after an update. Tell the shell to drop its cached icons once the new files are in place.
!macro customInstall
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  nsExec::Exec '"$SYSDIR\ie4uinit.exe" -show'
!macroend
