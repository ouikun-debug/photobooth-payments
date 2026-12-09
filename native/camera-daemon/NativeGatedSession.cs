using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;

namespace PbCameraDaemon
{
    /// <summary>
    /// Phase B/D scaffold for native Nikon MAID / Canon EDSDK.
    /// Keeps HTTP daemon alive for diagnostics but reports nativeReady=false until
    /// field smoke (Phase A) and an explicit runtime enable ship LV/capture.
    /// Bridge must treat nativeReady=false as unusable and keep digiCam fallback.
    /// </summary>
    internal sealed class NativeGatedSession : ICameraSession
    {
        private readonly CameraBackendKind _kind;
        private readonly string _sdkDir;
        private readonly string _modulePath;
        private readonly string _gateReason;
        private bool _disposed;
        private bool _sdkPresent;
        private string _lastError;
        private IntPtr _moduleHandle = IntPtr.Zero;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr LoadLibrary(string lpFileName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool FreeLibrary(IntPtr hModule);

        public NativeGatedSession(CameraBackendKind kind, string sdkDir)
        {
            if (kind != CameraBackendKind.Maid && kind != CameraBackendKind.Edsdk)
            {
                throw new ArgumentException("NativeGatedSession is only for maid|edsdk");
            }
            _kind = kind;
            _sdkDir = sdkDir ?? "";
            if (kind == CameraBackendKind.Maid)
            {
                _modulePath = FindFile(_sdkDir, "Type0003.md3");
                _gateReason =
                    "maid_gated: build native/maid-core (PbMaidCore.dll + Type0003.md3) then set PB_MAID_DIR. Keep digiCam fallback (PB_CAMERA_DIGICAM_FALLBACK=1). Set PB_CAMERA_MAID_RUNTIME=1 only after Phase B field soak.";
            }
            else
            {
                _modulePath = FindFile(_sdkDir, "EDSDK.dll");
                if (string.IsNullOrEmpty(_modulePath))
                {
                    _modulePath = FindFile(_sdkDir, "EdsImage.dll");
                }
                _gateReason =
                    "edsdk_gated: Phase D Canon EDSDK LV/capture not enabled until licensed SDK is present and field-soaked. Keep digiCam for Canon. Set PB_CAMERA_EDSDK_RUNTIME=1 only after soak.";
            }
            _lastError = _gateReason;
        }

        public void Start()
        {
            if (string.IsNullOrWhiteSpace(_sdkDir) || !Directory.Exists(_sdkDir))
            {
                _sdkPresent = false;
                _lastError =
                    CameraBackendConfig.ToWireName(_kind)
                    + "_sdk_dir_missing: set "
                    + (_kind == CameraBackendKind.Maid ? "PB_MAID_DIR" : "PB_EDSDK_DIR")
                    + " to the licensed SDK binary folder (gitignored; not in OTA by default).";
                return;
            }

            if (string.IsNullOrEmpty(_modulePath) || !File.Exists(_modulePath))
            {
                _sdkPresent = false;
                _lastError =
                    CameraBackendConfig.ToWireName(_kind)
                    + "_module_missing under "
                    + _sdkDir
                    + " (expected Type0003.md3 or EDSDK.dll).";
                return;
            }

            try
            {
                Directory.SetCurrentDirectory(Path.GetDirectoryName(_modulePath) ?? _sdkDir);
            }
            catch
            {
                // ignore
            }

            try
            {
                _moduleHandle = LoadLibrary(_modulePath);
                _sdkPresent = _moduleHandle != IntPtr.Zero;
                if (!_sdkPresent)
                {
                    _lastError =
                        CameraBackendConfig.ToWireName(_kind)
                        + "_LoadLibrary_failed for "
                        + _modulePath
                        + " (bitness? use x64 module with x64 daemon).";
                }
                else
                {
                    // DLL load proves Phase A packaging; LV/capture still gated.
                    _lastError = _gateReason;
                }
            }
            catch (Exception ex)
            {
                _sdkPresent = false;
                _lastError = CameraBackendConfig.ToWireName(_kind) + "_load_exception: " + ex.Message;
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            if (_moduleHandle != IntPtr.Zero)
            {
                try { FreeLibrary(_moduleHandle); } catch { }
                _moduleHandle = IntPtr.Zero;
            }
        }

        public void NoteReader()
        {
            // no-op while gated
        }

        public object BuildHealth()
        {
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "daemon", "pb-camera-daemon" },
                { "backend", CameraBackendConfig.ToWireName(_kind) },
                { "nativeReady", false },
                { "sdkPresent", _sdkPresent },
                { "sdkDir", _sdkDir ?? "" },
                { "modulePath", _modulePath ?? "" },
                { "cameraConnected", false },
                { "cameras", new List<object>() },
                { "liveViewActive", false },
                { "liveViewWanted", false },
                { "fps", 0 },
                { "seq", 0 },
                { "lastFrameAt", null },
                { "lastError", _lastError ?? "" },
                { "cutoverGate", "digicam_fallback_required_until_field_soak" },
                { "phase", _kind == CameraBackendKind.Maid ? "B_scaffold" : "D_scaffold" },
            };
        }

        public bool StartLiveView()
        {
            _lastError = _gateReason;
            return false;
        }

        public bool StopLiveView()
        {
            return true;
        }

        public byte[] GetLatestJpeg(out long seq)
        {
            seq = 0;
            return null;
        }

        public byte[] CaptureStill(string mode, int timeoutMs)
        {
            throw new InvalidOperationException(_gateReason);
        }

        public object GetExposureSettings()
        {
            return new Dictionary<string, object>
            {
                { "ok", false },
                { "supported", false },
                { "transport", CameraBackendConfig.ToWireName(_kind) },
                { "error", "exposure_settings_gated" },
                { "fields", new List<object>() },
            };
        }

        public object ApplyExposureSettings(IDictionary<string, string> values)
        {
            return new Dictionary<string, object>
            {
                { "ok", false },
                { "supported", false },
                { "transport", CameraBackendConfig.ToWireName(_kind) },
                { "error", "exposure_settings_gated" },
                { "results", new List<object>() },
            };
        }

        private static string FindFile(string dir, string fileName)
        {
            if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir)) return "";
            string direct = Path.Combine(dir, fileName);
            if (File.Exists(direct)) return direct;
            try
            {
                foreach (string path in Directory.GetFiles(dir, fileName, SearchOption.AllDirectories))
                {
                    return path;
                }
            }
            catch
            {
                // ignore
            }
            return "";
        }
    }
}
