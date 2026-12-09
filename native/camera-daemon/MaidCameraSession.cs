using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace PbCameraDaemon
{
    /// <summary>
    /// Phase B: native Nikon MAID via PbMaidCore.dll (built from local S-SDK on the booth).
    /// Bridge still requires PB_CAMERA_MAID_RUNTIME=1 before preferring this over digiCam.
    /// All MAID P/Invoke runs on a dedicated STA thread.
    /// </summary>
    internal sealed class MaidCameraSession : ICameraSession
    {
        private const string DllName = "PbMaidCore.dll";

        [DllImport(DllName, CallingConvention = CallingConvention.Cdecl, CharSet = CharSet.Ansi)]
        private static extern int pb_maid_init(string moduleDirUtf8);

        [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
        private static extern int pb_maid_connect_first_camera();

        [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
        private static extern int pb_maid_start_liveview();

        [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
        private static extern int pb_maid_stop_liveview();

        [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
        private static extern int pb_maid_pull_liveview_jpeg(byte[] outJpeg, int outCap, out int outLen);

        [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
        private static extern int pb_maid_capture_jpeg(byte[] outJpeg, int outCap, out int outLen, int timeoutMs);

        [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
        private static extern void pb_maid_shutdown();

        [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
        private static extern IntPtr pb_maid_last_error();

        [DllImport(DllName, CallingConvention = CallingConvention.Cdecl)]
        private static extern int pb_maid_is_connected();

        private readonly string _moduleDir;
        private readonly int _idleStopMs;
        private readonly object _frameGate = new object();
        private readonly object _jobGate = new object();
        private readonly Queue<Action> _staJobs = new Queue<Action>();
        private readonly AutoResetEvent _staWake = new AutoResetEvent(false);
        private readonly ManualResetEventSlim _ready = new ManualResetEventSlim(false);
        private readonly ManualResetEventSlim _stop = new ManualResetEventSlim(false);

        private Thread _staThread;
        private Exception _fatalStartError;
        private volatile bool _liveViewWanted;
        private volatile bool _liveViewRunning;
        private volatile bool _disposed;
        private volatile bool _nativeReady;
        private long _frameSeq;
        private byte[] _latestJpeg;
        private DateTime _lastReaderUtc = DateTime.UtcNow;
        private DateTime _lastFrameUtc = DateTime.MinValue;
        private double _fpsEstimate;
        private string _lastError = "";

        public MaidCameraSession(string moduleDir, int idleStopMs)
        {
            _moduleDir = moduleDir ?? "";
            _idleStopMs = Math.Max(1000, idleStopMs);
        }

        public static bool TryResolveModuleDir(string preferred, out string dir)
        {
            dir = null;
            string[] candidates =
            {
                preferred,
                Environment.GetEnvironmentVariable("PB_MAID_DIR"),
                Path.Combine(AppDomain.CurrentDomain.BaseDirectory ?? "", "maid"),
                Path.Combine(AppDomain.CurrentDomain.BaseDirectory ?? "", "..", "maid-core", "bin"),
            };
            foreach (string c in candidates)
            {
                if (string.IsNullOrWhiteSpace(c)) continue;
                string full = Path.GetFullPath(c.Trim());
                if (File.Exists(Path.Combine(full, "Type0003.md3")) &&
                    File.Exists(Path.Combine(full, DllName)))
                {
                    dir = full;
                    return true;
                }
            }
            return false;
        }

        public void Start()
        {
            _staThread = new Thread(StaMain)
            {
                IsBackground = true,
                Name = "pb-maid-sta",
            };
            _staThread.SetApartmentState(ApartmentState.STA);
            _staThread.Start();
            if (!_ready.Wait(45000))
            {
                throw new TimeoutException("MaidCameraSession STA did not become ready in 45s");
            }
            // Soft-fail connect keeps HTTP /health alive with nativeReady=false (digiCam fallback).
            if (_fatalStartError != null)
            {
                throw new InvalidOperationException(
                    "MaidCameraSession fatal: " + _fatalStartError.Message,
                    _fatalStartError);
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _stop.Set();
            _staWake.Set();
            try
            {
                if (_staThread != null && _staThread.IsAlive) _staThread.Join(8000);
            }
            catch
            {
                // ignore
            }
        }

        public void NoteReader()
        {
            _lastReaderUtc = DateTime.UtcNow;
        }

        public object BuildHealth()
        {
            lock (_frameGate)
            {
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "daemon", "pb-camera-daemon" },
                    { "backend", "maid" },
                    { "nativeReady", _nativeReady },
                    { "sdkPresent", true },
                    { "sdkDir", _moduleDir },
                    { "cameraConnected", _nativeReady },
                    {
                        "cameras",
                        _nativeReady
                            ? new List<object>
                            {
                                new Dictionary<string, object>
                                {
                                    { "name", "Nikon (MAID Type0003)" },
                                    { "brand", "Nikon" },
                                    { "serial", "" },
                                },
                            }
                            : new List<object>()
                    },
                    { "liveViewActive", _liveViewRunning },
                    { "liveViewWanted", _liveViewWanted },
                    { "fps", Math.Round(_fpsEstimate, 1) },
                    { "seq", _frameSeq },
                    { "lastFrameAt", _lastFrameUtc == DateTime.MinValue ? null : _lastFrameUtc.ToString("o") },
                    { "lastError", _lastError ?? "" },
                    { "cutoverGate", "digicam_fallback_required_until_field_soak" },
                    { "phase", "B_maid_capture_harden" },
                };
            }
        }

        public bool StartLiveView()
        {
            NoteReader();
            return InvokeOnSta(() =>
            {
                if (!_nativeReady) return false;
                _liveViewWanted = true;
                int rc = pb_maid_start_liveview();
                if (rc != 0)
                {
                    _lastError = MaidErr();
                    return false;
                }
                _liveViewRunning = true;
                return true;
            }, 15000);
        }

        public bool StopLiveView()
        {
            return InvokeOnSta(() =>
            {
                _liveViewWanted = false;
                try { pb_maid_stop_liveview(); } catch { }
                _liveViewRunning = false;
                return true;
            }, 10000);
        }

        public byte[] GetLatestJpeg(out long seq)
        {
            NoteReader();
            lock (_frameGate)
            {
                seq = _frameSeq;
                if (_latestJpeg == null || _latestJpeg.Length < 2) return null;
                var copy = new byte[_latestJpeg.Length];
                Buffer.BlockCopy(_latestJpeg, 0, copy, 0, _latestJpeg.Length);
                return copy;
            }
        }

        public byte[] CaptureStill(string mode, int timeoutMs)
        {
            NoteReader();
            int waitMs = Math.Max(5000, timeoutMs + 2000);
            return InvokeOnSta(() =>
            {
                if (!_nativeReady) throw new InvalidOperationException("no_camera_connected");
                bool resume = _liveViewWanted || _liveViewRunning;
                if (_liveViewRunning)
                {
                    try { pb_maid_stop_liveview(); } catch { }
                    _liveViewRunning = false;
                }
                var buf = new byte[16 * 1024 * 1024];
                int len;
                int rc = pb_maid_capture_jpeg(buf, buf.Length, out len, Math.Max(3000, timeoutMs));
                if (rc != 0 || len < 200)
                {
                    _lastError = MaidErr();
                    if (resume)
                    {
                        try { pb_maid_start_liveview(); _liveViewRunning = true; } catch { }
                    }
                    throw new InvalidOperationException("maid_capture_failed: " + _lastError);
                }
                var jpeg = new byte[len];
                Buffer.BlockCopy(buf, 0, jpeg, 0, len);
                if (resume)
                {
                    try { pb_maid_start_liveview(); _liveViewRunning = true; } catch { }
                }
                return jpeg;
            }, waitMs);
        }

        public object GetExposureSettings()
        {
            return new Dictionary<string, object>
            {
                { "ok", false },
                { "supported", false },
                { "transport", "maid" },
                { "error", "maid_exposure_settings_not_wired" },
                { "fields", new List<object>() },
                { "hint", "Use digicam_devices / digiCamControl Local Setup for ISO/shutter until MAID CapSet path ships." },
            };
        }

        public object ApplyExposureSettings(System.Collections.Generic.IDictionary<string, string> values)
        {
            return new Dictionary<string, object>
            {
                { "ok", false },
                { "supported", false },
                { "transport", "maid" },
                { "error", "maid_exposure_settings_not_wired" },
                { "results", new List<object>() },
            };
        }

        private T InvokeOnSta<T>(Func<T> fn, int timeoutMs)
        {
            if (_disposed) throw new ObjectDisposedException("MaidCameraSession");
            if (_staThread != null && Thread.CurrentThread.ManagedThreadId == _staThread.ManagedThreadId)
            {
                return fn();
            }

            T result = default(T);
            Exception err = null;
            var done = new ManualResetEventSlim(false);
            lock (_jobGate)
            {
                _staJobs.Enqueue(() =>
                {
                    try
                    {
                        result = fn();
                    }
                    catch (Exception ex)
                    {
                        err = ex;
                    }
                    finally
                    {
                        done.Set();
                    }
                });
            }
            _staWake.Set();
            if (!done.Wait(timeoutMs))
            {
                throw new TimeoutException("MaidCameraSession STA invoke timeout (" + timeoutMs + "ms)");
            }
            if (err != null)
            {
                throw new InvalidOperationException(err.Message, err);
            }
            return result;
        }

        private void DrainStaJobs()
        {
            while (true)
            {
                Action job = null;
                lock (_jobGate)
                {
                    if (_staJobs.Count == 0) break;
                    job = _staJobs.Dequeue();
                }
                try { job(); } catch { }
            }
        }

        private void StaMain()
        {
            try
            {
                try { Directory.SetCurrentDirectory(_moduleDir); } catch { }
                try { SetDllDirectory(_moduleDir); } catch { }

                int rc = pb_maid_init(_moduleDir);
                if (rc != 0)
                {
                    // DLL/module missing is fatal — fall back to NativeGatedSession by exiting Start().
                    _fatalStartError = new InvalidOperationException("pb_maid_init: " + MaidErr());
                    _nativeReady = false;
                    _lastError = _fatalStartError.Message;
                    return;
                }

                rc = pb_maid_connect_first_camera();
                if (rc != 0)
                {
                    // Soft fail: keep daemon for /health; Bridge keeps digiCam until camera is ready.
                    _nativeReady = false;
                    _lastError = "pb_maid_connect: " + MaidErr();
                    _fatalStartError = null;
                }
                else
                {
                    _nativeReady = true;
                    _lastError = "";
                    _fatalStartError = null;
                }
            }
            catch (Exception ex)
            {
                _nativeReady = false;
                _fatalStartError = ex;
                _lastError = ex.Message;
            }
            finally
            {
                _ready.Set();
            }

            if (_fatalStartError != null) return;

            while (!_stop.Wait(0))
            {
                try
                {
                    DrainStaJobs();
                    PumpLiveViewOnce();
                    MaybeIdleStop();
                }
                catch (Exception ex)
                {
                    _lastError = "pump: " + ex.Message;
                }
                _staWake.WaitOne(33);
            }

            try { DrainStaJobs(); } catch { }
            try { pb_maid_stop_liveview(); } catch { }
            try { pb_maid_shutdown(); } catch { }
        }

        private void PumpLiveViewOnce()
        {
            if (!_liveViewWanted || !_nativeReady) return;
            if (!_liveViewRunning)
            {
                if (pb_maid_start_liveview() != 0)
                {
                    _lastError = MaidErr();
                    return;
                }
                _liveViewRunning = true;
            }
            var buf = new byte[2 * 1024 * 1024];
            int len;
            if (pb_maid_pull_liveview_jpeg(buf, buf.Length, out len) != 0 || len < 200) return;
            var jpeg = new byte[len];
            Buffer.BlockCopy(buf, 0, jpeg, 0, len);
            lock (_frameGate)
            {
                _latestJpeg = jpeg;
                _frameSeq += 1;
                var now = DateTime.UtcNow;
                if (_lastFrameUtc != DateTime.MinValue)
                {
                    double dt = (now - _lastFrameUtc).TotalSeconds;
                    if (dt > 0.001 && dt < 2.0)
                    {
                        double inst = 1.0 / dt;
                        _fpsEstimate = _fpsEstimate <= 0 ? inst : (_fpsEstimate * 0.7 + inst * 0.3);
                    }
                }
                _lastFrameUtc = now;
            }
        }

        private void MaybeIdleStop()
        {
            if (!_liveViewWanted) return;
            if ((DateTime.UtcNow - _lastReaderUtc).TotalMilliseconds < _idleStopMs) return;
            _liveViewWanted = false;
            try { pb_maid_stop_liveview(); } catch { }
            _liveViewRunning = false;
        }

        private static string MaidErr()
        {
            try
            {
                IntPtr p = pb_maid_last_error();
                if (p == IntPtr.Zero) return "maid_error";
                return Marshal.PtrToStringAnsi(p) ?? "maid_error";
            }
            catch
            {
                return "maid_error";
            }
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool SetDllDirectory(string lpPathName);
    }
}
