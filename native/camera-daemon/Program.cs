using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

namespace PbCameraDaemon
{
    /// <summary>
    /// Headless loopback DSLR daemon for PhotoBooth.
    /// Loads digiCamControl's CameraControl.Devices.dll (Nikon MAID + Canon EDSDK) via reflection —
    /// no WPF windows, no CameraControl.exe GUI.
    /// </summary>
    internal static class Program
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool SetDllDirectory(string lpPathName);

        [STAThread]
        private static int Main(string[] args)
        {
            string dccDir = ResolveDigiCamDir(args);
            string listenUrl = ResolveListenUrl(args);
            int idleStopMs = ResolveIdleStopMs(args);

            if (string.IsNullOrWhiteSpace(dccDir) || !Directory.Exists(dccDir))
            {
                Console.Error.WriteLine("pb-camera-daemon: digiCamControl folder not found. Set DCC_DIR or install digiCamControl.");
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
                // Best-effort; native EDSDK/Nikon modules still resolve via PATH/CurrentDirectory.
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

            var worker = new CameraWorker(dccDir, idleStopMs);
            try
            {
                worker.Start();
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("pb-camera-daemon: camera worker failed to start: " + ex.Message);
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

            Console.WriteLine("pb-camera-daemon listening on " + listenUrl + " (DCC_DIR=" + dccDir + ")");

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
            string fromArg = GetArg(args, "--dcc-dir");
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
            string fromArg = GetArg(args, "--listen");
            if (!string.IsNullOrWhiteSpace(fromArg)) return NormalizeListen(fromArg);

            string fromEnv = Environment.GetEnvironmentVariable("PB_CAMERA_DAEMON_URL");
            if (!string.IsNullOrWhiteSpace(fromEnv)) return NormalizeListen(fromEnv);

            return "http://127.0.0.1:5514/";
        }

        private static int ResolveIdleStopMs(string[] args)
        {
            string fromArg = GetArg(args, "--idle-stop-ms");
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

        private static string GetArg(string[] args, string name)
        {
            if (args == null) return null;
            for (int i = 0; i < args.Length; i++)
            {
                if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    return args[i + 1];
                }
                if (args[i] != null && args[i].StartsWith(name + "=", StringComparison.OrdinalIgnoreCase))
                {
                    return args[i].Substring(name.Length + 1);
                }
            }
            return null;
        }
    }
}
