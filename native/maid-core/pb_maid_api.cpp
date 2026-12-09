/**
 * Photobooth thin C API over Nikon Type0003 MAID helpers.
 * Links against Function.cpp + CallBack.cpp from the local S-SDK tree (not vendored in git).
 */
#define PB_MAID_CORE_EXPORTS
#include "pb_maid_api.h"

#ifdef _WINDOWS
#include <windows.h>
#endif

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "Maid3.h"
#include "Maid3d1.h"
#include "CtrlSample.h"

#define LIVEVIEW_HEADER_SIZE 128

static char g_lastError[512] = "";
static LPRefObj g_refMod = NULL;
static LPRefObj g_refSrc = NULL;
static int g_connected = 0;
static int g_liveOn = 0;

static void set_err(const char* msg)
{
  if (!msg) msg = "unknown";
  strncpy(g_lastError, msg, sizeof(g_lastError) - 1);
  g_lastError[sizeof(g_lastError) - 1] = '\0';
}

static BOOL select_first_source_id(LPRefObj pRefMod, ULONG* pulSrcID)
{
  BOOL bRet;
  NkMAIDEnum stEnum;
  LPNkMAIDCapInfo pCapInfo = GetCapInfo(pRefMod, kNkMAIDCapability_Children);
  if (pCapInfo == NULL) return false;
  if (pCapInfo->ulType != kNkMAIDCapType_Enum) return false;
  if (!CheckCapabilityOperation(pRefMod, kNkMAIDCapability_Children, kNkMAIDCapOperation_Get)) return false;

  memset(&stEnum, 0, sizeof(stEnum));
  bRet = Command_CapGet(pRefMod->pObject, kNkMAIDCapability_Children, kNkMAIDDataType_EnumPtr, (NKPARAM)&stEnum, NULL, NULL);
  if (!bRet) return false;
  if (stEnum.ulElements == 0 || stEnum.wPhysicalBytes != 4) return false;

  stEnum.pData = malloc(stEnum.ulElements * stEnum.wPhysicalBytes);
  if (!stEnum.pData) return false;
  bRet = Command_CapGetArray(pRefMod->pObject, kNkMAIDCapability_Children, kNkMAIDDataType_EnumPtr, (NKPARAM)&stEnum, NULL, NULL);
  if (!bRet) {
    free(stEnum.pData);
    return false;
  }
  *pulSrcID = ((ULONG*)stEnum.pData)[0];
  free(stEnum.pData);
  return true;
}

extern "C" {

PB_MAID_API const char* pb_maid_last_error(void)
{
  return g_lastError;
}

PB_MAID_API int pb_maid_is_connected(void)
{
  return g_connected;
}

PB_MAID_API int pb_maid_init(const char* module_dir_utf8)
{
  char modulePath[MAX_PATH];
  BOOL bRet;

  pb_maid_shutdown();
  set_err("");

  if (!module_dir_utf8 || !module_dir_utf8[0]) {
    set_err("module_dir empty");
    return -1;
  }

#ifdef _WINDOWS
  if (!SetCurrentDirectoryA(module_dir_utf8)) {
    set_err("SetCurrentDirectory failed for module_dir");
    return -2;
  }
#endif

  _snprintf(modulePath, sizeof(modulePath), "%s\\Type0003.md3", module_dir_utf8);
  modulePath[sizeof(modulePath) - 1] = '\0';

  bRet = Load_Module(modulePath);
  if (!bRet) {
    // Fall back to Search_Module in current directory (sample helper).
    bRet = Search_Module(modulePath);
    if (bRet) bRet = Load_Module(modulePath);
  }
  if (!bRet) {
    set_err("Load_Module Type0003.md3 failed (check PB_MAID_DIR / x64 binaries / VC++ redist)");
    return -3;
  }

  g_refMod = (LPRefObj)malloc(sizeof(RefObj));
  if (!g_refMod) {
    set_err("oom RefObj module");
    return -4;
  }
  InitRefObj(g_refMod);
  g_refMod->pObject = (LPNkMAIDObject)malloc(sizeof(NkMAIDObject));
  if (!g_refMod->pObject) {
    set_err("oom NkMAIDObject module");
    free(g_refMod);
    g_refMod = NULL;
    return -4;
  }
  g_refMod->pObject->refClient = (NKREF)g_refMod;

  if (!Command_Open(NULL, g_refMod->pObject, 0)) {
    set_err("Command_Open module failed");
    free(g_refMod->pObject);
    free(g_refMod);
    g_refMod = NULL;
    return -5;
  }
  if (!EnumCapabilities(g_refMod->pObject, &(g_refMod->ulCapCount), &(g_refMod->pCapArray), NULL, NULL)) {
    set_err("EnumCapabilities module failed");
    pb_maid_shutdown();
    return -6;
  }
  if (!SetProc(g_refMod)) {
    set_err("SetProc module failed");
    pb_maid_shutdown();
    return -7;
  }
  if (CheckCapabilityOperation(g_refMod, kNkMAIDCapability_ModuleMode, kNkMAIDCapOperation_Set)) {
    if (!Command_CapSet(g_refMod->pObject, kNkMAIDCapability_ModuleMode, kNkMAIDDataType_Unsigned,
                        (NKPARAM)kNkMAIDModuleMode_Controller, NULL, NULL)) {
      set_err("ModuleMode Controller failed");
      pb_maid_shutdown();
      return -8;
    }
  }

  // Allow USB enumerate / device-added events to settle.
  for (int i = 0; i < 40; i++) {
    Command_Async(g_refMod->pObject);
#ifdef _WINDOWS
    Sleep(25);
#endif
  }

  set_err("init ok");
  return 0;
}

PB_MAID_API int pb_maid_connect_first_camera(void)
{
  ULONG ulSrcID = 0;
  if (!g_refMod) {
    set_err("not initialized");
    return -1;
  }
  if (g_connected && g_refSrc) return 0;

  for (int i = 0; i < 20; i++) {
    Command_Async(g_refMod->pObject);
#ifdef _WINDOWS
    Sleep(50);
#endif
  }

  if (!select_first_source_id(g_refMod, &ulSrcID) || ulSrcID == 0) {
    set_err("no Nikon source (is camera PTP + USB connected? close digiCam first)");
    return -2;
  }
  if (!AddChild(g_refMod, (SLONG)ulSrcID)) {
    set_err("AddChild source failed");
    return -3;
  }
  g_refSrc = GetRefChildPtr_ID(g_refMod, (SLONG)ulSrcID);
  if (!g_refSrc) {
    set_err("GetRefChildPtr_ID source failed");
    return -4;
  }

  Command_CapGet(g_refSrc->pObject, kNkMAIDCapability_CameraType, kNkMAIDDataType_UnsignedPtr,
                 (NKPARAM)&g_ulCameraType, NULL, NULL);

  g_connected = 1;
  set_err("connected");
  return 0;
}

PB_MAID_API int pb_maid_start_liveview(void)
{
  if (!g_refSrc) {
    set_err("not connected");
    return -1;
  }
  if (!CheckCapabilityOperation(g_refSrc, kNkMAIDCapability_LiveViewStatus, kNkMAIDCapOperation_Set)) {
    set_err("LiveViewStatus set not supported");
    return -2;
  }
  if (!Command_CapSet(g_refSrc->pObject, kNkMAIDCapability_LiveViewStatus, kNkMAIDDataType_Unsigned,
                      (NKPARAM)kNkMAIDLiveViewStatus_ON, NULL, NULL)) {
    set_err("LiveViewStatus ON failed (battery/PTP/prohibit?)");
    return -3;
  }
  g_liveOn = 1;
  set_err("liveview on");
  return 0;
}

PB_MAID_API int pb_maid_stop_liveview(void)
{
  if (!g_refSrc) return 0;
  if (CheckCapabilityOperation(g_refSrc, kNkMAIDCapability_LiveViewStatus, kNkMAIDCapOperation_Set)) {
    Command_CapSet(g_refSrc->pObject, kNkMAIDCapability_LiveViewStatus, kNkMAIDDataType_Unsigned,
                   (NKPARAM)kNkMAIDLiveViewStatus_OFF, NULL, NULL);
  }
  g_liveOn = 0;
  return 0;
}

PB_MAID_API int pb_maid_pull_liveview_jpeg(unsigned char* out_jpeg, int out_cap, int* out_len)
{
  NkMAIDArray stArray;
  unsigned char* pucData;
  int jpegLen;

  if (out_len) *out_len = 0;
  if (!g_refSrc || !out_jpeg || out_cap < 200) {
    set_err("pull_liveview bad args / not connected");
    return -1;
  }
  if (!g_liveOn) {
    if (pb_maid_start_liveview() != 0) return -2;
  }

  memset(&stArray, 0, sizeof(stArray));
  if (!GetArrayCapability(g_refSrc, kNkMAIDCapability_GetLiveViewImage, &stArray)) {
    set_err("GetLiveViewImage failed");
    return -3;
  }
  pucData = (unsigned char*)stArray.pData;
  if (!pucData || stArray.ulElements <= (ULONG)LIVEVIEW_HEADER_SIZE) {
    if (stArray.pData) free(stArray.pData);
    set_err("LiveView payload too small");
    return -4;
  }
  jpegLen = (int)(stArray.ulElements - LIVEVIEW_HEADER_SIZE);
  if (jpegLen > out_cap) jpegLen = out_cap;
  memcpy(out_jpeg, pucData + LIVEVIEW_HEADER_SIZE, (size_t)jpegLen);
  free(stArray.pData);
  if (out_len) *out_len = jpegLen;
  if (jpegLen < 200 || out_jpeg[0] != 0xFF || out_jpeg[1] != 0xD8) {
    set_err("LiveView bytes are not JPEG");
    return -5;
  }
  set_err("liveview jpeg ok");
  return 0;
}

PB_MAID_API int pb_maid_capture_jpeg(unsigned char* out_jpeg, int out_cap, int* out_len, int timeout_ms)
{
  BOOL wasLive;
  ULONG ulCount = 0;
  LPRefCompletionProc pRefCompletion;
  int waited = 0;

  if (out_len) *out_len = 0;
  if (!g_refSrc || !out_jpeg || out_cap < 200) {
    set_err("capture bad args / not connected");
    return -1;
  }

  wasLive = g_liveOn ? TRUE : FALSE;
  if (wasLive) pb_maid_stop_liveview();

  pRefCompletion = (LPRefCompletionProc)malloc(sizeof(RefCompletionProc));
  if (!pRefCompletion) {
    set_err("oom completion");
    return -2;
  }
  pRefCompletion->pulCount = &ulCount;
  pRefCompletion->pRef = NULL;
  pRefCompletion->nResult = 0;

  if (!Command_CapStart(g_refSrc->pObject, kNkMAIDCapability_Capture, (LPNKFUNC)CompletionProc, (NKREF)pRefCompletion)) {
    free(pRefCompletion);
    set_err("Capture CapStart failed");
    if (wasLive) pb_maid_start_liveview();
    return -3;
  }

  if (timeout_ms < 3000) timeout_ms = 3000;
  while (ulCount < 1 && waited < timeout_ms) {
    Command_Async(g_refSrc->pObject);
#ifdef _WINDOWS
    Sleep(20);
#endif
    waited += 20;
  }
  // CompletionProc frees pRefCompletion when done; if timed out, leave it (sample pattern).
  if (ulCount < 1) {
    set_err("capture timeout");
    if (wasLive) pb_maid_start_liveview();
    return -4;
  }

  // Prefer a live-view-quality pull as a fast path is not available after capture;
  // try GetPreviewImageNormal into buffer when present.
  {
    NkMAIDArray stArray;
    memset(&stArray, 0, sizeof(stArray));
    if (GetArrayCapability(g_refSrc, kNkMAIDCapability_GetPreviewImageNormal, &stArray) && stArray.pData) {
      int n = (int)(stArray.ulElements * stArray.wPhysicalBytes);
      if (n > out_cap) n = out_cap;
      memcpy(out_jpeg, stArray.pData, (size_t)n);
      free(stArray.pData);
      if (out_len) *out_len = n;
      if (n > 200 && out_jpeg[0] == 0xFF && out_jpeg[1] == 0xD8) {
        set_err("capture preview jpeg ok");
        if (wasLive) pb_maid_start_liveview();
        return 0;
      }
    }
  }

  set_err("capture completed but JPEG extract not available (item acquire TODO) — use digiCam fallback");
  if (wasLive) pb_maid_start_liveview();
  return -5;
}

PB_MAID_API void pb_maid_shutdown(void)
{
  g_liveOn = 0;
  g_connected = 0;
  g_refSrc = NULL;
  if (g_refMod) {
    Close_Module(g_refMod);
    free(g_refMod);
    g_refMod = NULL;
  }
#ifdef _WINDOWS
  if (g_hInstModule) {
    FreeLibrary(g_hInstModule);
    g_hInstModule = NULL;
  }
#endif
  g_pMAIDEntryPoint = NULL;
}

} // extern "C"
