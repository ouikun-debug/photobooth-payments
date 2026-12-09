using System;
using System.IO;

namespace PbCameraDaemon
{
    internal enum CameraBackendKind
    {
        DigicamDevices = 0,
        Maid = 1,
        Edsdk = 2,
    }

    /// <summary>
    /// Resolves PB_CAMERA_BACKEND. Default remains digicam_devices until field soak
    /// enables maid/edsdk (strict cutover — never implicit).
    /// </summary>
    internal static class CameraBackendConfig
    {
        public static CameraBackendKind Resolve(string[] args)
        {
            string raw = GetArg(args, "--backend");
            if (string.IsNullOrWhiteSpace(raw))
            {
                raw = Environment.GetEnvironmentVariable("PB_CAMERA_BACKEND");
            }
            return Parse(raw);
        }

        public static CameraBackendKind Parse(string raw)
        {
            string v = (raw ?? "").Trim().ToLowerInvariant();
            if (v.Length == 0 || v == "auto" || v == "digicam" || v == "digicam_devices" || v == "dcc" || v == "devices")
            {
                // "auto" intentionally maps to digicam_devices until native runtime flags are proven in field.
                return CameraBackendKind.DigicamDevices;
            }
            if (v == "maid" || v == "nikon" || v == "type0003" || v == "s-sdk")
            {
                return CameraBackendKind.Maid;
            }
            if (v == "edsdk" || v == "canon")
            {
                return CameraBackendKind.Edsdk;
            }
            throw new ArgumentException(
                "Unknown PB_CAMERA_BACKEND '" + raw + "'. Use digicam_devices | maid | edsdk.");
        }

        public static string ToWireName(CameraBackendKind kind)
        {
            switch (kind)
            {
                case CameraBackendKind.Maid:
                    return "maid";
                case CameraBackendKind.Edsdk:
                    return "edsdk";
                default:
                    return "digicam_devices";
            }
        }

        public static string ResolveMaidModuleDir(string[] args)
        {
            string fromArg = GetArg(args, "--maid-dir");
            if (!string.IsNullOrWhiteSpace(fromArg)) return fromArg.Trim();
            string fromEnv = Environment.GetEnvironmentVariable("PB_MAID_DIR");
            if (!string.IsNullOrWhiteSpace(fromEnv)) return fromEnv.Trim();

            // Prefer Phase B build output (PbMaidCore.dll + Type0003.md3) beside the daemon.
            string besideDaemon = Path.GetFullPath(
                Path.Combine(AppDomain.CurrentDomain.BaseDirectory ?? "", "..", "maid-core", "bin"));
            if (Directory.Exists(besideDaemon) &&
                File.Exists(Path.Combine(besideDaemon, "PbMaidCore.dll")) &&
                File.Exists(Path.Combine(besideDaemon, "Type0003.md3")))
            {
                return besideDaemon;
            }

            // Local gitignored SDK tree (dev / booth sidecar — not packed into OTA by default).
            string repoHint = Environment.GetEnvironmentVariable("PB_REPO_ROOT");
            if (!string.IsNullOrWhiteSpace(repoHint))
            {
                string maidBin = Path.Combine(repoHint.Trim(), "native", "maid-core", "bin");
                if (Directory.Exists(maidBin) &&
                    File.Exists(Path.Combine(maidBin, "PbMaidCore.dll")))
                {
                    return maidBin;
                }
                string candidate = Path.Combine(
                    repoHint.Trim(),
                    "S-SDKD5000-011BF-ALLIN",
                    "Module",
                    "Win",
                    "Binary Files",
                    "x64");
                if (Directory.Exists(candidate)) return candidate;
            }
            return "";
        }

        public static string ResolveEdsdkDir(string[] args)
        {
            string fromArg = GetArg(args, "--edsdk-dir");
            if (!string.IsNullOrWhiteSpace(fromArg)) return fromArg.Trim();
            string fromEnv = Environment.GetEnvironmentVariable("PB_EDSDK_DIR");
            if (!string.IsNullOrWhiteSpace(fromEnv)) return fromEnv.Trim();
            return "";
        }

        public static string GetArg(string[] args, string name)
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
