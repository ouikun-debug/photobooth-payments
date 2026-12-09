#pragma once

#ifdef __cplusplus
extern "C" {
#endif

#ifdef _WIN32
#ifdef PB_MAID_CORE_EXPORTS
#define PB_MAID_API __declspec(dllexport)
#else
#define PB_MAID_API __declspec(dllimport)
#endif
#else
#define PB_MAID_API
#endif

/** 0 = ok, negative = error codes (see messages via pb_maid_last_error). */
PB_MAID_API int pb_maid_init(const char* module_dir_utf8);
PB_MAID_API int pb_maid_connect_first_camera(void);
PB_MAID_API int pb_maid_start_liveview(void);
PB_MAID_API int pb_maid_stop_liveview(void);
/** Copy Live View JPEG (header stripped) into out_jpeg. Returns 0 on success. */
PB_MAID_API int pb_maid_pull_liveview_jpeg(unsigned char* out_jpeg, int out_cap, int* out_len);
/**
 * Fire Capture, wait for DRAM item child, then acquire File/JPEG (IssueAcquire-equivalent).
 * Falls back to GetPreviewImageNormal (32-byte header stripped) if full acquire is non-JPEG.
 * Returns 0 on success.
 */
PB_MAID_API int pb_maid_capture_jpeg(unsigned char* out_jpeg, int out_cap, int* out_len, int timeout_ms);
PB_MAID_API void pb_maid_shutdown(void);
PB_MAID_API const char* pb_maid_last_error(void);
PB_MAID_API int pb_maid_is_connected(void);

#ifdef __cplusplus
}
#endif
