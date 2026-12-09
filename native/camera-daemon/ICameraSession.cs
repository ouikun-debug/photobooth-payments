using System;
using System.Collections.Generic;

namespace PbCameraDaemon
{
    /// <summary>
    /// Shared surface for digiCam Devices.dll, native MAID, and native EDSDK backends.
    /// Loopback HTTP stays identical so Bridge/Kiosk contracts do not change.
    /// </summary>
    internal interface ICameraSession : IDisposable
    {
        void Start();
        void NoteReader();
        object BuildHealth();
        bool StartLiveView();
        bool StopLiveView();
        byte[] GetLatestJpeg(out long seq);
        byte[] CaptureStill(string mode, int timeoutMs);
        /// <summary>ISO / shutter / aperture / EV / WB for Local Setup. Unsupported backends return supported=false.</summary>
        object GetExposureSettings();
        object ApplyExposureSettings(IDictionary<string, string> values);
    }
}
