using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

namespace PbCameraDaemon
{
    /// <summary>
    /// Headless loopback DSLR daemon for PhotoBooth.
    /// Default backend: digiCamControl CameraControl.Devices.dll (Nikon MAID + Canon EDSDK via DCC).
    /// Optional backends: maid | edsdk (gated until field soak — Bridge must keep digiCam fallback).
    /// </summary>
    internal static class Program
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool SetDllDirectory(string lpPathName);

        [STAThread]
        private static int Main(string[] args)
        {
            CameraBackendKind backend;
            try
            {
                backend = CameraBackendConfig.Resolve(args);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("pb-camera-daemon: " + ex.Message);
                return 1;
            }

            string listenUrl;
            try
            {
                listenUrl = ResolveListenUrl(args);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("pb-camera-daemon: " + ex.Message);
                return 1;
            }

            int idleStopMs = ResolveIdleStopMs(args);
            ICameraSession worker;

            if (backend == CameraBackendKind.Maid)
            {
                string maidDir = CameraBackendConfig.ResolveMaidModuleDir(args);
                string resolved;
                if (MaidCameraSession.TryResolveModuleDir(maidDir, out resolved) &&
                    File.Exists(Path.Combine(resolved, "PbMaidCore.dll")))
                {
                    try
                    {
                        SetDllDirectory(resolved);
                    }
                    catch
                    {
                        // best-effort
                    }
                    worker = new MaidCameraSession(resolved, idleStopMs);
                    Console.WriteLine(
                        "pb-camera-daemon backend=maid via PbMaidCore.dll (" + resolved + "). Keep digiCam fallback until soak; set PB_CAMERA_MAID_RUNTIME=1 to prefer.");
                }
                else
                {
                    worker = new NativeGatedSession(CameraBackendKind.Maid, maidDir);
                    Console.WriteLine(
                        "pb-camera-daemon backend=maid GATED (build native/maid-core on booth; PbMaidCore.dll + Type0003.md3 required). digiCam fallback required.");
                }
            }
            else if (backend == CameraBackendKind.Edsdk)
            {
                string edsdkDir = CameraBackendConfig.ResolveEdsdkDir(args);
                worker = new NativeGatedSession(CameraBackendKind.Edsdk, edsdkDir);
                Console.WriteLine(
                    "pb-camera-daemon backend=edsdk (GATED — nativeReady=false until Phase D soak). digiCam fallback required for Canon.");
            }
            else
            {
                string dccDir = ResolveDigiCamDir(args);
                if (string.IsNullOrWhiteSpace(dccDir) || !Directory.Exists(dccDir))
                {
                    Console.Error.WriteLine(
                        "pb-camera-daemon: digiCamControl folder not found. Set DCC_DIR or install digiCamControl.");
                    return 2;
                }

                string devicesDll = Path.Combine(dccDir, "CameraControl.Devices.dll");
                if (!File.Exists(devicesDll))
                {
                    Console.Error.WriteLine("pb-camera-daemon: missing CameraControl.Devices.dll in " + dccDir);
                    return 3;
                }

                try
                {
                    SetDllDirectory(dccDir);
                }
                catch
                {
                    // Best-effort
                }

                try
                {
                    Directory.SetCurrentDirectory(dccDir);
                }
                catch
                {
                    // ignore
                }

                AppDomain.CurrentDomain.AssemblyResolve += (sender, resolveArgs) =>
                {
                    try
                    {
                        var name = new AssemblyName(resolveArgs.Name).Name + ".dll";
                        string candidate = Path.Combine(dccDir, name);
                        if (File.Exists(candidate))
                        {
                            return Assembly.LoadFrom(candidate);
                        }
                    }
                    catch
                    {
                        // ignore
                    }
                    return null;
                };

                worker = new CameraWorker(dccDir, idleStopMs, "digicam_devices");
            }

            try
            {
                worker.Start();
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("pb-camera-daemon: camera worker failed to start: " + ex.Message);
                try { worker.Dispose(); } catch { }
                return 4;
            }

            var server = new LoopbackHttpServer(listenUrl, worker);
            try
            {
                server.Start();
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("pb-camera-daemon: HTTP listen failed on " + listenUrl + ": " + ex.Message);
                worker.Dispose();
                return 5;
            }

            Console.WriteLine(
                "pb-camera-daemon listening on "
                    + listenUrl
                    + " backend="
                    + CameraBackendConfig.ToWireName(backend));

            var exit = new ManualResetEvent(false);
            Console.CancelKeyPress += (s, e) =>
            {
                e.Cancel = true;
                exit.Set();
            };

            try
            {
                AppDomain.CurrentDomain.ProcessExit += (s, e) =>
                {
                    try { exit.Set(); } catch { }
                };
            }
            catch
            {
                // ignore
            }

            exit.WaitOne();
            try { server.Stop(); } catch { }
            try { worker.Dispose(); } catch { }
            return 0;
        }

        private static string ResolveDigiCamDir(string[] args)
        {
            string fromArg = CameraBackendConfig.GetArg(args, "--dcc-dir");
            if (!string.IsNullOrWhiteSpace(fromArg)) return fromArg.Trim();

            string fromEnv = Environment.GetEnvironmentVariable("DCC_DIR");
            if (!string.IsNullOrWhiteSpace(fromEnv)) return fromEnv.Trim();

            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string candidate = Path.Combine(pf86, "digiCamControl");
            if (Directory.Exists(candidate)) return candidate;

            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            candidate = Path.Combine(pf, "digiCamControl");
            if (Directory.Exists(candidate)) return candidate;

            return candidate;
        }

        private static string ResolveListenUrl(string[] args)
        {
            string fromArg = CameraBackendConfig.GetArg(args, "--listen");
            if (!string.IsNullOrWhiteSpace(fromArg)) return NormalizeListen(fromArg);

            string fromEnv = Environment.GetEnvironmentVariable("PB_CAMERA_DAEMON_URL");
            if (!string.IsNullOrWhiteSpace(fromEnv)) return NormalizeListen(fromEnv);

            return "http://127.0.0.1:5514/";
        }

        private static int ResolveIdleStopMs(string[] args)
        {
            string fromArg = CameraBackendConfig.GetArg(args, "--idle-stop-ms");
            int parsed;
            if (!string.IsNullOrWhiteSpace(fromArg) && int.TryParse(fromArg, out parsed) && parsed >= 1000)
            {
                return parsed;
            }
            string fromEnv = Environment.GetEnvironmentVariable("PB_CAMERA_IDLE_STOP_MS");
            if (!string.IsNullOrWhiteSpace(fromEnv) && int.TryParse(fromEnv, out parsed) && parsed >= 1000)
            {
                return parsed;
            }
            return 10000;
        }

        private static string NormalizeListen(string raw)
        {
            string s = (raw ?? "").Trim();
            if (s.Length == 0) return "http://127.0.0.1:5514/";
            if (!s.EndsWith("/")) s += "/";
            if (s.StartsWith("http://127.0.0.1:", StringComparison.OrdinalIgnoreCase) ||
                s.StartsWith("http://localhost:", StringComparison.OrdinalIgnoreCase))
            {
                return s;
            }
            throw new ArgumentException("Listen URL must be loopback http://127.0.0.1:PORT/");
        }
    }
}
