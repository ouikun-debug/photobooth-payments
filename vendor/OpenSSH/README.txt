Offline OpenSSH Server packages for One-Click installs without GitHub/Windows FoD.

Bundled:
- OpenSSH-Win64.zip (from PowerShell/Win32-OpenSSH releases)

Optional:
- Place OpenSSH-ARM64.zip here for ARM64 booths, then re-run npm run pack:windows.

scripts/windows-bootstrap.ps1 reads these zips when Windows FoD / online MSI is unavailable.
