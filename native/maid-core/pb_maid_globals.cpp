// Globals normally defined in Nikon Type0003 sample main.cpp.
// CallBack.cpp already defines g_bFirstCall — do not redefine it here.

#ifdef _WINDOWS
#include <windows.h>
#endif

#include "Maid3.h"

LPMAIDEntryPointProc g_pMAIDEntryPoint = NULL;
ULONG g_ulCameraType = 0;
UCHAR g_bFileRemoved = false;
#ifdef _WINDOWS
HINSTANCE g_hInstModule = NULL;
#endif
