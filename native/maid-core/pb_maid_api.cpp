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
#define PREVIEW_IMAGE_HEADER_SIZE 32
#define PB_MAX_ITEM_IDS 64

static char g_lastError[512] = "";
static LPRefObj g_refMod = NULL;
static LPRefObj g_refSrc = NULL;
static int g_connected = 0;
static int g_liveOn = 0;

typedef struct tagPbJpegAcquire {
  unsigned char* pBuffer;
  ULONG ulOffset;
  ULONG ulTotal;
  ULONG ulFileDataType;
  BOOL fRemoveObject;
} PbJpegAcquire;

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

static void pb_idle_async(LPNkMAIDObject pObject, ULONG* pulCount, ULONG ulEndCount, int timeout_ms)
{
  int waited = 0;
  if (timeout_ms < 1) timeout_ms = 1;
  while (pulCount && *pulCount < ulEndCount && waited < timeout_ms) {
    if (pObject) Command_Async(pObject);
    if (g_refSrc && g_refSrc->pObject && g_refSrc->pObject != pObject) Command_Async(g_refSrc->pObject);
    if (g_refMod && g_refMod->pObject) Command_Async(g_refMod->pObject);
#ifdef _WINDOWS
    Sleep(10);
#endif
    waited += 10;
  }
}

static int enum_source_item_ids(LPRefObj pRefSrc, ULONG* ids, int maxIds)
{
  BOOL bRet;
  NkMAIDEnum stEnum;
  int n = 0;
  ULONG i;
  LPNkMAIDCapInfo pCapInfo;

  if (!pRefSrc || !ids || maxIds < 1) return 0;
  pCapInfo = GetCapInfo(pRefSrc, kNkMAIDCapability_Children);
  if (pCapInfo == NULL || pCapInfo->ulType != kNkMAIDCapType_Enum) return 0;
  if (!CheckCapabilityOperation(pRefSrc, kNkMAIDCapability_Children, kNkMAIDCapOperation_Get)) return 0;

  memset(&stEnum, 0, sizeof(stEnum));
  bRet = Command_CapGet(pRefSrc->pObject, kNkMAIDCapability_Children, kNkMAIDDataType_EnumPtr, (NKPARAM)&stEnum, NULL, NULL);
  if (!bRet || stEnum.ulElements == 0 || stEnum.wPhysicalBytes != 4) return 0;

  stEnum.pData = malloc(stEnum.ulElements * stEnum.wPhysicalBytes);
  if (!stEnum.pData) return 0;
  bRet = Command_CapGetArray(pRefSrc->pObject, kNkMAIDCapability_Children, kNkMAIDDataType_EnumPtr, (NKPARAM)&stEnum, NULL, NULL);
  if (!bRet) {
    free(stEnum.pData);
    return 0;
  }
  for (i = 0; i < stEnum.ulElements && n < maxIds; i++) {
    ids[n++] = ((ULONG*)stEnum.pData)[i];
  }
  free(stEnum.pData);
  return n;
}

static int id_in_list(ULONG id, const ULONG* ids, int count)
{
  int i;
  for (i = 0; i < count; i++) {
    if (ids[i] == id) return 1;
  }
  return 0;
}

static ULONG find_new_item_id(const ULONG* before, int beforeCount, const ULONG* after, int afterCount)
{
  int i;
  for (i = afterCount - 1; i >= 0; i--) {
    if (!id_in_list(after[i], before, beforeCount)) return after[i];
  }
  return 0;
}

static int copy_jpeg_bytes(const unsigned char* src, int srcLen, unsigned char* out, int outCap, int* outLen)
{
  int n;
  if (!src || srcLen < 200 || !out || outCap < 200) return 0;
  if (src[0] != 0xFF || src[1] != 0xD8) return 0;
  n = srcLen > outCap ? outCap : srcLen;
  memcpy(out, src, (size_t)n);
  if (outLen) *outLen = n;
  return 1;
}

static void close_open_source_items(LPRefObj pRefSrc)
{
  if (!pRefSrc) return;
  while (pRefSrc->ulChildCount > 0) {
    LPRefObj child = ((LPRefObj*)pRefSrc->pRefChildArray)[0];
    if (!child) break;
    RemoveChild(pRefSrc, child->lMyID);
  }
}

static void delete_dram_item(LPRefObj pRefSrc, ULONG itemId)
{
  if (!pRefSrc || itemId == 0) return;
  Command_CapSet(pRefSrc->pObject, kNkMAIDCapability_CurrentPreviewID, kNkMAIDDataType_Unsigned, (NKPARAM)itemId, NULL, NULL);
  if (CheckCapabilityOperation(pRefSrc, kNkMAIDCapability_DeleteDramImage, kNkMAIDCapOperation_Start)) {
    Command_CapStart(pRefSrc->pObject, kNkMAIDCapability_DeleteDramImage, NULL, NULL);
    Command_Async(pRefSrc->pObject);
  }
  if (GetRefChildPtr_ID(pRefSrc, (SLONG)itemId) != NULL) {
    RemoveChild(pRefSrc, (SLONG)itemId);
  }
}

static NKERROR CALLPASCAL CALLBACK PbJpegDataProc(NKREF ref, LPVOID pInfo, LPVOID pData)
{
  LPNkMAIDDataInfo pDataInfo = (LPNkMAIDDataInfo)pInfo;
  PbJpegAcquire* st = (PbJpegAcquire*)ref;
  if (!st || !pDataInfo) return kNkMAIDResult_UnexpectedError;

  if (pDataInfo->ulType & kNkMAIDDataObjType_File) {
    LPNkMAIDFileInfo pFileInfo = (LPNkMAIDFileInfo)pInfo;
    if (st->ulOffset == 0 && st->pBuffer == NULL) {
      if (pFileInfo->ulTotalLength == 0) return kNkMAIDResult_UnexpectedError;
      st->pBuffer = (unsigned char*)malloc(pFileInfo->ulTotalLength);
      st->ulTotal = pFileInfo->ulTotalLength;
      st->ulFileDataType = pFileInfo->ulFileDataType;
      st->fRemoveObject = pFileInfo->fRemoveObject;
    }
    if (st->pBuffer == NULL) return kNkMAIDResult_OutOfMemory;
    if (st->ulOffset + pFileInfo->ulLength > st->ulTotal) return kNkMAIDResult_UnexpectedError;
    memcpy(st->pBuffer + st->ulOffset, pData, pFileInfo->ulLength);
    st->ulOffset += pFileInfo->ulLength;
  }
  // Raw plane Image deliveries are ignored — photobooth needs File/JPEG.
  return kNkMAIDResult_NoError;
}

static void CALLPASCAL CALLBACK PbAcquireCompletionProc(LPNkMAIDObject pObject, ULONG ulCommand, ULONG ulParam,
                                                        ULONG ulDataType, NKPARAM data, NKREF refComplete, NKERROR nResult)
{
  LPRefCompletionProc pComp = (LPRefCompletionProc)refComplete;
  (void)pObject;
  (void)ulCommand;
  (void)ulParam;
  (void)ulDataType;
  (void)data;
  if (!pComp) return;
  pComp->nResult = nResult;
  if (pComp->pulCount) (*pComp->pulCount)++;
  // Intentionally do NOT free PbJpegAcquire buffer — caller owns it.
  free(pComp);
}

static int try_preview_jpeg_for_item(LPRefObj pRefSrc, ULONG itemId, unsigned char* out, int outCap, int* outLen)
{
  NkMAIDArray stArray;
  ULONG total;
  int ok = 0;

  if (!Command_CapSet(pRefSrc->pObject, kNkMAIDCapability_CurrentPreviewID, kNkMAIDDataType_Unsigned, (NKPARAM)itemId, NULL,
                      NULL)) {
    return 0;
  }
  memset(&stArray, 0, sizeof(stArray));
  if (!GetArrayCapability(pRefSrc, kNkMAIDCapability_GetPreviewImageNormal, &stArray) || stArray.pData == NULL) {
    if (stArray.pData) free(stArray.pData);
    return 0;
  }
  total = stArray.ulElements * stArray.wPhysicalBytes;
  if (total > (ULONG)PREVIEW_IMAGE_HEADER_SIZE) {
    ok = copy_jpeg_bytes((unsigned char*)stArray.pData + PREVIEW_IMAGE_HEADER_SIZE, (int)(total - PREVIEW_IMAGE_HEADER_SIZE),
                         out, outCap, outLen);
  }
  free(stArray.pData);
  return ok;
}

static int try_acquire_image_jpeg(LPRefObj pRefItm, unsigned char* out, int outCap, int* outLen, int timeout_ms)
{
  LPRefObj pRefDat = NULL;
  PbJpegAcquire acq;
  NkMAIDCallback stProc;
  LPRefCompletionProc pComp;
  ULONG ulCount = 0;
  BOOL bRet;
  int ok = 0;

  memset(&acq, 0, sizeof(acq));

  if (GetRefChildPtr_ID(pRefItm, kNkMAIDDataObjType_Image) == NULL) {
    if (!AddChild(pRefItm, (SLONG)kNkMAIDDataObjType_Image)) return 0;
  }
  pRefDat = GetRefChildPtr_ID(pRefItm, kNkMAIDDataObjType_Image);
  if (!pRefDat) return 0;
  if (!CheckCapabilityOperation(pRefDat, kNkMAIDCapability_DataProc, kNkMAIDCapOperation_Set)) return 0;

  pComp = (LPRefCompletionProc)malloc(sizeof(RefCompletionProc));
  if (!pComp) return 0;
  pComp->pulCount = &ulCount;
  pComp->pRef = NULL;
  pComp->nResult = 0;

  stProc.pProc = (LPNKFUNC)PbJpegDataProc;
  stProc.refProc = (NKREF)&acq;

  bRet = Command_CapSet(pRefDat->pObject, kNkMAIDCapability_DataProc, kNkMAIDDataType_CallbackPtr, (NKPARAM)&stProc, NULL, NULL);
  if (!bRet) {
    free(pComp);
    return 0;
  }

  bRet = Command_CapStart(pRefDat->pObject, kNkMAIDCapability_Acquire, (LPNKFUNC)PbAcquireCompletionProc, (NKREF)pComp);
  if (!bRet) {
    Command_CapSet(pRefDat->pObject, kNkMAIDCapability_DataProc, kNkMAIDDataType_Null, (NKPARAM)NULL, NULL, NULL);
    free(pComp);
    return 0;
  }

  pb_idle_async(pRefDat->pObject, &ulCount, 1, timeout_ms);
  Command_CapSet(pRefDat->pObject, kNkMAIDCapability_DataProc, kNkMAIDDataType_Null, (NKPARAM)NULL, NULL, NULL);

  if (ulCount >= 1 && acq.pBuffer && acq.ulOffset >= 200) {
    if (acq.ulFileDataType == kNkMAIDFileDataType_JPEG || (acq.pBuffer[0] == 0xFF && acq.pBuffer[1] == 0xD8)) {
      ok = copy_jpeg_bytes(acq.pBuffer, (int)acq.ulOffset, out, outCap, outLen);
    }
  }

  if (acq.pBuffer) free(acq.pBuffer);
  if (GetRefChildPtr_ID(pRefItm, kNkMAIDDataObjType_Image) != NULL) {
    RemoveChild(pRefItm, (SLONG)kNkMAIDDataObjType_Image);
  }
  return ok;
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
  ULONG beforeIds[PB_MAX_ITEM_IDS];
  ULONG afterIds[PB_MAX_ITEM_IDS];
  int beforeCount = 0;
  int afterCount = 0;
  ULONG itemId = 0;
  int pollWait = 0;
  int pollBudget;
  int gotJpeg = 0;
  const char* how = NULL;
  LPRefObj pRefItm = NULL;

  if (out_len) *out_len = 0;
  if (!g_refSrc || !out_jpeg || out_cap < 200) {
    set_err("capture bad args / not connected");
    return -1;
  }

  wasLive = g_liveOn ? TRUE : FALSE;
  if (wasLive) pb_maid_stop_liveview();

  // Drop any previously opened item children so DRAM enum stays clean.
  close_open_source_items(g_refSrc);
  beforeCount = enum_source_item_ids(g_refSrc, beforeIds, PB_MAX_ITEM_IDS);

  pRefCompletion = (LPRefCompletionProc)malloc(sizeof(RefCompletionProc));
  if (!pRefCompletion) {
    set_err("oom completion");
    if (wasLive) pb_maid_start_liveview();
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

  if (timeout_ms < 5000) timeout_ms = 5000;
  pb_idle_async(g_refSrc->pObject, &ulCount, 1, timeout_ms);
  // CompletionProc frees pRefCompletion when done; if timed out, leave it (sample pattern).
  if (ulCount < 1) {
    set_err("capture timeout");
    if (wasLive) pb_maid_start_liveview();
    return -4;
  }

  // Wait for a new DRAM item child (Type0003 posts after CapStart Capture + Async).
  pollBudget = timeout_ms;
  while (pollWait < pollBudget) {
    Command_Async(g_refSrc->pObject);
    if (g_refMod) Command_Async(g_refMod->pObject);
    afterCount = enum_source_item_ids(g_refSrc, afterIds, PB_MAX_ITEM_IDS);
    itemId = find_new_item_id(beforeIds, beforeCount, afterIds, afterCount);
    if (itemId != 0) break;
#ifdef _WINDOWS
    Sleep(40);
#endif
    pollWait += 40;
  }

  if (itemId == 0) {
    set_err("capture ok but no DRAM item child — use digiCam fallback");
    if (wasLive) pb_maid_start_liveview();
    return -5;
  }

  if (!AddChild(g_refSrc, (SLONG)itemId)) {
    set_err("AddChild item failed after capture");
    if (wasLive) pb_maid_start_liveview();
    return -6;
  }
  pRefItm = GetRefChildPtr_ID(g_refSrc, (SLONG)itemId);
  if (!pRefItm) {
    set_err("GetRefChildPtr_ID item failed after capture");
    if (wasLive) pb_maid_start_liveview();
    return -6;
  }

  // 1) Full Image object Acquire (File/JPEG) — print-quality path.
  if (try_acquire_image_jpeg(pRefItm, out_jpeg, out_cap, out_len, timeout_ms)) {
    gotJpeg = 1;
    how = "item acquire jpeg ok";
  }

  // 2) Fallback: CurrentPreviewID + GetPreviewImageNormal (32-byte header stripped).
  if (!gotJpeg && try_preview_jpeg_for_item(g_refSrc, itemId, out_jpeg, out_cap, out_len)) {
    gotJpeg = 1;
    how = "item preview jpeg ok";
  }

  delete_dram_item(g_refSrc, itemId);

  if (!gotJpeg) {
    set_err("capture item present but JPEG acquire failed (NEF-only?) — use digiCam fallback");
    if (wasLive) pb_maid_start_liveview();
    return -7;
  }

  set_err(how ? how : "capture jpeg ok");
  if (wasLive) pb_maid_start_liveview();
  return 0;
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
