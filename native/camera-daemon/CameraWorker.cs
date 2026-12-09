using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Reflection.Emit;
using System.Threading;

namespace PbCameraDaemon
{
    /// <summary>
    /// STA-owned digiCamControl Devices session: Live View JPEG in RAM + mutexed still capture.
    /// All CameraControl.Devices.dll calls go through reflection so this project compiles without a DLL reference.
    /// Default production backend until MAID/EDSDK field soak (Phase C/D).
    /// </summary>
    internal sealed class CameraWorker : ICameraSession
    {
        private readonly string _dccDir;
        private readonly int _idleStopMs;
        private readonly string _backendName;
        private readonly object _gate = new object();
        private readonly object _frameGate = new object();
        private readonly ManualResetEventSlim _ready = new ManualResetEventSlim(false);
        private readonly ManualResetEventSlim _stop = new ManualResetEventSlim(false);

        private Thread _staThread;
        private Exception _startError;

        private Assembly _devicesAsm;
        private object _manager;
        private object _selectedCamera;
        private Delegate _photoCapturedHandler;

        private volatile bool _liveViewWanted;
        private volatile bool _liveViewRunning;
        private volatile bool _disposed;
        private long _frameSeq;
        private byte[] _latestJpeg;
        private DateTime _lastReaderUtc = DateTime.UtcNow;
        private DateTime _lastFrameUtc = DateTime.MinValue;
        private double _fpsEstimate;
        private string _lastError = "";

        public CameraWorker(string dccDir, int idleStopMs, string backendName = "digicam_devices")
        {
            _dccDir = dccDir;
            _idleStopMs = Math.Max(1000, idleStopMs);
            _backendName = string.IsNullOrWhiteSpace(backendName) ? "digicam_devices" : backendName.Trim();
        }

        public void Start()
        {
            _staThread = new Thread(StaMain)
            {
                IsBackground = true,
                Name = "pb-camera-sta",
            };
            _staThread.SetApartmentState(ApartmentState.STA);
            _staThread.Start();
            if (!_ready.Wait(30000))
            {
                throw new TimeoutException("Camera worker STA thread did not become ready in 30s");
            }
            if (_startError != null)
            {
                throw new InvalidOperationException("Camera worker failed: " + _startError.Message, _startError);
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _stop.Set();
            try
            {
                if (_staThread != null && _staThread.IsAlive)
                {
                    _staThread.Join(8000);
                }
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
            var cameras = ListCameras();
            bool connected = cameras.Count > 0;
            lock (_frameGate)
            {
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "daemon", "pb-camera-daemon" },
                    { "backend", _backendName },
                    { "nativeReady", true },
                    { "cameraConnected", connected },
                    { "cameras", cameras },
                    { "liveViewActive", _liveViewRunning },
                    { "liveViewWanted", _liveViewWanted },
                    { "fps", Math.Round(_fpsEstimate, 1) },
                    { "seq", _frameSeq },
                    { "lastFrameAt", _lastFrameUtc == DateTime.MinValue ? null : _lastFrameUtc.ToString("o") },
                    { "lastError", _lastError ?? "" },
                    { "dccDir", _dccDir },
                    { "cutoverGate", "digicam_fallback_required_until_field_soak" },
                    { "phase", "production_digicam_devices" },
                };
            }
        }

        public bool StartLiveView()
        {
            NoteReader();
            lock (_gate)
            {
                EnsureSelectedCameraLocked();
                if (_selectedCamera == null) return false;
                _liveViewWanted = true;
                try
                {
                    Invoke(_selectedCamera, "StartLiveView");
                    _liveViewRunning = true;
                    return true;
                }
                catch (Exception ex)
                {
                    _lastError = "StartLiveView: " + Unwrap(ex);
                    return false;
                }
            }
        }

        public bool StopLiveView()
        {
            lock (_gate)
            {
                _liveViewWanted = false;
                if (_selectedCamera == null)
                {
                    _liveViewRunning = false;
                    return true;
                }
                try
                {
                    Invoke(_selectedCamera, "StopLiveView");
                }
                catch (Exception ex)
                {
                    _lastError = "StopLiveView: " + Unwrap(ex);
                }
                _liveViewRunning = false;
                return true;
            }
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
            bool resumeLv;
            lock (_gate)
            {
                EnsureSelectedCameraLocked();
                if (_selectedCamera == null)
                {
                    throw new InvalidOperationException("no_camera_connected");
                }

                resumeLv = _liveViewWanted || _liveViewRunning;
                if (_liveViewRunning)
                {
                    try { Invoke(_selectedCamera, "StopLiveView"); } catch { }
                    _liveViewRunning = false;
                    Thread.Sleep(40);
                }

                string tempFile = Path.Combine(Path.GetTempPath(), "pb-cam-" + Guid.NewGuid().ToString("N") + ".jpg");
                var done = new ManualResetEventSlim(false);
                Exception transferError = null;
                byte[] jpeg = null;

                EventHandler<object> onCaptured = null;
                try
                {
                    onCaptured = (sender, eventArgs) =>
                    {
                        try
                        {
                            object handle = GetProp(eventArgs, "Handle");
                            object cam = GetProp(eventArgs, "CameraDevice") ?? _selectedCamera;
                            Invoke(cam, "TransferFile", handle, tempFile);
                            try { SetProp(cam, "IsBusy", false); } catch { }
                            if (File.Exists(tempFile))
                            {
                                jpeg = File.ReadAllBytes(tempFile);
                            }
                        }
                        catch (Exception ex)
                        {
                            transferError = ex;
                        }
                        finally
                        {
                            try { if (File.Exists(tempFile)) File.Delete(tempFile); } catch { }
                            done.Set();
                        }
                    };

                    AttachPhotoCaptured(_selectedCamera, onCaptured);

                    string captureMethod = string.Equals(mode, "CaptureNoAf", StringComparison.OrdinalIgnoreCase)
                        ? "CapturePhotoNoAf"
                        : "CapturePhoto";
                    try { SetProp(_selectedCamera, "CaptureInSdRam", true); } catch { }
                    Invoke(_selectedCamera, captureMethod);

                    if (!done.Wait(Math.Max(3000, timeoutMs)))
                    {
                        throw new TimeoutException("capture_timeout");
                    }
                    if (transferError != null)
                    {
                        throw new InvalidOperationException("capture_transfer_failed: " + Unwrap(transferError), transferError);
                    }
                    if (jpeg == null || jpeg.Length < 200 || jpeg[0] != 0xFF || jpeg[1] != 0xD8)
                    {
                        throw new InvalidOperationException("capture_invalid_jpeg");
                    }
                    return jpeg;
                }
                finally
                {
                    if (onCaptured != null)
                    {
                        try { DetachPhotoCaptured(_selectedCamera, onCaptured); } catch { }
                    }
                    if (resumeLv && !_disposed)
                    {
                        try
                        {
                            Invoke(_selectedCamera, "StartLiveView");
                            _liveViewRunning = true;
                            _liveViewWanted = true;
                        }
                        catch (Exception ex)
                        {
                            _lastError = "ResumeLiveView: " + Unwrap(ex);
                        }
                    }
                }
            }
        }

        private void StaMain()
        {
            try
            {
                string dllPath = Path.Combine(_dccDir, "CameraControl.Devices.dll");
                _devicesAsm = Assembly.LoadFrom(dllPath);
                Type managerType = _devicesAsm.GetType("CameraControl.Devices.CameraDeviceManager", true);
                _manager = Activator.CreateInstance(managerType);
                try { SetProp(_manager, "DetectWebcams", false); } catch { }
                try { SetProp(_manager, "StartInNewThread", false); } catch { }

                // Connect USB cameras (blocks briefly while probing PTP/WIA/EDSDK/MAID).
                Invoke(_manager, "ConnectToCamera", true);
                EnsureSelectedCameraLocked();
                _startError = null;
            }
            catch (Exception ex)
            {
                _startError = ex;
            }
            finally
            {
                _ready.Set();
            }

            if (_startError != null)
            {
                return;
            }

            while (!_stop.Wait(33))
            {
                try
                {
                    PumpLiveViewOnce();
                    MaybeIdleStop();
                }
                catch (Exception ex)
                {
                    _lastError = "pump: " + Unwrap(ex);
                    Thread.Sleep(100);
                }
            }

            try
            {
                lock (_gate)
                {
                    if (_selectedCamera != null)
                    {
                        try { Invoke(_selectedCamera, "StopLiveView"); } catch { }
                        try { Invoke(_selectedCamera, "Close"); } catch { }
                    }
                    if (_manager != null)
                    {
                        try { Invoke(_manager, "CloseAll"); } catch { }
                    }
                }
            }
            catch
            {
                // ignore shutdown errors
            }
        }

        private void PumpLiveViewOnce()
        {
            if (!_liveViewWanted || _selectedCamera == null) return;

            object lvData;
            lock (_gate)
            {
                if (!_liveViewWanted || _selectedCamera == null) return;
                if (!_liveViewRunning)
                {
                    try
                    {
                        Invoke(_selectedCamera, "StartLiveView");
                        _liveViewRunning = true;
                    }
                    catch (Exception ex)
                    {
                        _lastError = "StartLiveView: " + Unwrap(ex);
                        return;
                    }
                }
                try
                {
                    lvData = Invoke(_selectedCamera, "GetLiveViewImage");
                }
                catch (Exception ex)
                {
                    _lastError = "GetLiveViewImage: " + Unwrap(ex);
                    return;
                }
            }

            byte[] jpeg = ExtractJpeg(lvData);
            if (jpeg == null) return;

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
            StopLiveView();
        }

        private void EnsureSelectedCameraLocked()
        {
            if (_manager == null) return;
            object selected = GetProp(_manager, "SelectedCameraDevice");
            if (IsRealCamera(selected))
            {
                _selectedCamera = selected;
                return;
            }

            object connected = GetProp(_manager, "ConnectedDevices");
            object first = FirstCollectionItem(connected);
            if (IsRealCamera(first))
            {
                try { SetProp(_manager, "SelectedCameraDevice", first); } catch { }
                _selectedCamera = first;
                return;
            }
            _selectedCamera = null;
        }

        private List<object> ListCameras()
        {
            var list = new List<object>();
            object connected = null;
            lock (_gate)
            {
                if (_manager != null)
                {
                    try { connected = GetProp(_manager, "ConnectedDevices"); } catch { }
                }
            }
            if (connected == null) return list;

            try
            {
                foreach (object cam in Enumerate(connected))
                {
                    if (!IsRealCamera(cam)) continue;
                    string name = Str(GetProp(cam, "DeviceName"));
                    if (string.IsNullOrWhiteSpace(name)) name = Str(GetProp(cam, "DisplayName"));
                    string brand = Str(GetProp(cam, "Manufacturer"));
                    string serial = Str(GetProp(cam, "SerialNumber"));
                    list.Add(new Dictionary<string, object>
                    {
                        { "name", name },
                        { "brand", brand },
                        { "serial", serial },
                    });
                }
            }
            catch
            {
                // ignore enumeration races
            }
            return list;
        }

        private static bool IsRealCamera(object cam)
        {
            if (cam == null) return false;
            string typeName = cam.GetType().Name ?? "";
            if (typeName.IndexOf("NotConnected", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            try
            {
                object connected = GetProp(cam, "IsConnected");
                if (connected is bool && !(bool)connected) return false;
            }
            catch
            {
                // some stubs omit IsConnected
            }
            string name = Str(GetProp(cam, "DeviceName"));
            if (string.IsNullOrWhiteSpace(name)) name = Str(GetProp(cam, "DisplayName"));
            return !string.IsNullOrWhiteSpace(name);
        }

        private static byte[] ExtractJpeg(object lvData)
        {
            if (lvData == null) return null;
            byte[] imageData = GetProp(lvData, "ImageData") as byte[];
            if (imageData == null || imageData.Length < 4) return null;
            int pos = 0;
            try
            {
                object p = GetProp(lvData, "ImageDataPosition");
                if (p is int) pos = (int)p;
            }
            catch
            {
                pos = 0;
            }
            if (pos < 0 || pos >= imageData.Length - 2) pos = 0;

            // Prefer FF D8 scan if position is wrong.
            if (!(imageData[pos] == 0xFF && imageData[pos + 1] == 0xD8))
            {
                for (int i = 0; i < imageData.Length - 1; i++)
                {
                    if (imageData[i] == 0xFF && imageData[i + 1] == 0xD8)
                    {
                        pos = i;
                        break;
                    }
                }
            }
            if (!(imageData[pos] == 0xFF && imageData[pos + 1] == 0xD8)) return null;

            int len = imageData.Length - pos;
            var jpeg = new byte[len];
            Buffer.BlockCopy(imageData, pos, jpeg, 0, len);
            return jpeg;
        }

        private void AttachPhotoCaptured(object camera, EventHandler<object> handler)
        {
            EventInfo ev = camera.GetType().GetEvent("PhotoCaptured");
            if (ev == null) throw new InvalidOperationException("PhotoCaptured event missing");
            _photoCapturedHandler = CreatePhotoCapturedDelegate(ev.EventHandlerType, handler);
            ev.AddEventHandler(camera, _photoCapturedHandler);
        }

        private void DetachPhotoCaptured(object camera, EventHandler<object> handler)
        {
            EventInfo ev = camera.GetType().GetEvent("PhotoCaptured");
            if (ev == null || _photoCapturedHandler == null) return;
            ev.RemoveEventHandler(camera, _photoCapturedHandler);
            _photoCapturedHandler = null;
        }

        private static Delegate CreatePhotoCapturedDelegate(Type handlerType, EventHandler<object> handler)
        {
            // PhotoCapturedEventHandler(object sender, PhotoCapturedEventArgs eventArgs)
            MethodInfo invoke = handlerType.GetMethod("Invoke");
            ParameterInfo[] ps = invoke.GetParameters();
            if (ps.Length != 2)
            {
                throw new InvalidOperationException("Unexpected PhotoCaptured signature");
            }

            var holder = new CaptureHandlerHolder(handler);
            MethodInfo bridge = typeof(CaptureHandlerHolder).GetMethod(
                "OnPhotoCaptured",
                BindingFlags.Instance | BindingFlags.Public);

            // DynamicMethod adapts the concrete PhotoCapturedEventArgs parameter to object.
            var dyn = new DynamicMethod(
                "PbPhotoCapturedBridge",
                typeof(void),
                new[] { typeof(CaptureHandlerHolder), ps[0].ParameterType, ps[1].ParameterType },
                typeof(CaptureHandlerHolder),
                true);
            ILGenerator il = dyn.GetILGenerator();
            il.Emit(OpCodes.Ldarg_0);
            il.Emit(OpCodes.Ldarg_1);
            il.Emit(OpCodes.Ldarg_2);
            il.Emit(OpCodes.Call, bridge);
            il.Emit(OpCodes.Ret);
            return dyn.CreateDelegate(handlerType, holder);
        }

        private sealed class CaptureHandlerHolder
        {
            private readonly EventHandler<object> _handler;
            public CaptureHandlerHolder(EventHandler<object> handler) { _handler = handler; }
            public void OnPhotoCaptured(object sender, object eventArgs)
            {
                _handler(sender, eventArgs);
            }
        }

        private static IEnumerable<object> Enumerate(object collection)
        {
            var enumerable = collection as System.Collections.IEnumerable;
            if (enumerable == null) yield break;
            foreach (object item in enumerable)
            {
                yield return item;
            }
        }

        private static object FirstCollectionItem(object collection)
        {
            foreach (object item in Enumerate(collection))
            {
                return item;
            }
            return null;
        }

        private static object Invoke(object target, string method, params object[] args)
        {
            if (target == null) throw new ArgumentNullException("target");
            MethodInfo mi = FindMethod(target.GetType(), method, args == null ? 0 : args.Length);
            if (mi == null) throw new MissingMethodException(target.GetType().FullName, method);
            try
            {
                return mi.Invoke(target, args);
            }
            catch (TargetInvocationException tie)
            {
                throw tie.InnerException ?? tie;
            }
        }

        private static MethodInfo FindMethod(Type type, string name, int argc)
        {
            foreach (MethodInfo mi in type.GetMethods(BindingFlags.Instance | BindingFlags.Public))
            {
                if (!string.Equals(mi.Name, name, StringComparison.Ordinal)) continue;
                if (mi.GetParameters().Length == argc) return mi;
            }
            return type.GetMethod(name, BindingFlags.Instance | BindingFlags.Public);
        }

        private static object GetProp(object target, string name)
        {
            if (target == null) return null;
            PropertyInfo pi = target.GetType().GetProperty(name, BindingFlags.Instance | BindingFlags.Public);
            if (pi == null) return null;
            return pi.GetValue(target, null);
        }

        private static void SetProp(object target, string name, object value)
        {
            PropertyInfo pi = target.GetType().GetProperty(name, BindingFlags.Instance | BindingFlags.Public);
            if (pi == null) return;
            pi.SetValue(target, value, null);
        }

        private static string Str(object value)
        {
            return value == null ? "" : Convert.ToString(value) ?? "";
        }

        private static string Unwrap(Exception ex)
        {
            Exception cur = ex;
            while (cur is TargetInvocationException && cur.InnerException != null)
            {
                cur = cur.InnerException;
            }
            return cur != null ? cur.Message : "unknown";
        }

        private static readonly string[][] ExposurePropMap = new[]
        {
            new[] { "iso", "IsoNumber" },
            new[] { "shutterSpeed", "ShutterSpeed" },
            new[] { "aperture", "FNumber" },
            new[] { "exposureComp", "ExposureCompensation" },
            new[] { "whiteBalance", "WhiteBalance" },
        };

        public object GetExposureSettings()
        {
            lock (_gate)
            {
                EnsureSelectedCameraLocked();
                if (_selectedCamera == null)
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "supported", false },
                        { "transport", _backendName },
                        { "error", "no_camera" },
                        { "fields", new List<object>() },
                    };
                }

                var fields = new List<object>();
                int readable = 0;
                foreach (string[] map in ExposurePropMap)
                {
                    string key = map[0];
                    string propName = map[1];
                    string current = "";
                    var options = new List<string>();
                    try
                    {
                        object pv = GetProp(_selectedCamera, propName);
                        if (pv != null)
                        {
                            object val = GetProp(pv, "Value");
                            if (val == null) val = GetProp(pv, "ValueAsString");
                            current = Str(val).Trim();
                            object values = GetProp(pv, "Values") ?? GetProp(pv, "ValuesAsString");
                            foreach (object item in Enumerate(values))
                            {
                                string s = Str(item).Trim();
                                if (!string.IsNullOrEmpty(s) && !options.Contains(s)) options.Add(s);
                            }
                            if (!string.IsNullOrEmpty(current) || options.Count > 0) readable += 1;
                        }
                    }
                    catch (Exception ex)
                    {
                        _lastError = "GetExposure " + key + ": " + Unwrap(ex);
                    }
                    fields.Add(new Dictionary<string, object>
                    {
                        { "key", key },
                        { "current", current },
                        { "options", options },
                    });
                }

                return new Dictionary<string, object>
                {
                    { "ok", readable > 0 },
                    { "supported", readable > 0 },
                    { "transport", _backendName },
                    { "fields", fields },
                };
            }
        }

        public object ApplyExposureSettings(IDictionary<string, string> values)
        {
            lock (_gate)
            {
                EnsureSelectedCameraLocked();
                var results = new List<object>();
                if (_selectedCamera == null || values == null)
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "supported", false },
                        { "transport", _backendName },
                        { "error", "no_camera" },
                        { "results", results },
                    };
                }

                foreach (string[] map in ExposurePropMap)
                {
                    string key = map[0];
                    string propName = map[1];
                    if (!values.ContainsKey(key)) continue;
                    string desired = values[key] == null ? "" : values[key].Trim();
                    if (string.IsNullOrEmpty(desired)) continue;
                    bool ok = false;
                    string error = "";
                    try
                    {
                        object pv = GetProp(_selectedCamera, propName);
                        if (pv == null) throw new MissingMemberException(propName);
                        try
                        {
                            SetProp(pv, "Value", desired);
                            ok = true;
                        }
                        catch
                        {
                            // Some PropertyValue setters want typed values — retry via Set method if present.
                            try
                            {
                                Invoke(pv, "SetValue", desired);
                                ok = true;
                            }
                            catch (Exception ex2)
                            {
                                error = Unwrap(ex2);
                            }
                        }
                    }
                    catch (Exception ex)
                    {
                        error = Unwrap(ex);
                    }
                    results.Add(new Dictionary<string, object>
                    {
                        { "key", key },
                        { "ok", ok },
                        { "value", desired },
                        { "error", error },
                    });
                }

                bool allOk = results.Count > 0;
                foreach (object row in results)
                {
                    var d = row as Dictionary<string, object>;
                    if (d == null || !true.Equals(d["ok"])) allOk = false;
                }

                return new Dictionary<string, object>
                {
                    { "ok", allOk },
                    { "supported", true },
                    { "transport", _backendName },
                    { "results", results },
                };
            }
        }
    }
}
