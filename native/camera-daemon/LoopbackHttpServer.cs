using System;
using System.Collections.Generic;
using System.Net;
using System.Text;
using System.Threading;

namespace PbCameraDaemon
{
    /// <summary>
    /// Minimal HttpListener bound to loopback only (default http://127.0.0.1:5514/).
    /// </summary>
    internal sealed class LoopbackHttpServer
    {
        private readonly string _prefix;
        private readonly ICameraSession _worker;
        private HttpListener _listener;
        private Thread _acceptThread;
        private volatile bool _running;

        public LoopbackHttpServer(string prefix, ICameraSession worker)
        {
            if (string.IsNullOrWhiteSpace(prefix)) throw new ArgumentException("prefix");
            if (worker == null) throw new ArgumentNullException("worker");
            string p = prefix.Trim();
            if (!p.EndsWith("/")) p += "/";
            if (!(p.StartsWith("http://127.0.0.1:", StringComparison.OrdinalIgnoreCase) ||
                  p.StartsWith("http://localhost:", StringComparison.OrdinalIgnoreCase)))
            {
                throw new ArgumentException("HTTP prefix must be loopback only");
            }
            _prefix = p;
            _worker = worker;
        }

        public void Start()
        {
            _listener = new HttpListener();
            _listener.Prefixes.Add(_prefix);
            _listener.Start();
            _running = true;
            _acceptThread = new Thread(AcceptLoop)
            {
                IsBackground = true,
                Name = "pb-camera-http",
            };
            _acceptThread.Start();
        }

        public void Stop()
        {
            _running = false;
            try { if (_listener != null) _listener.Stop(); } catch { }
            try { if (_listener != null) _listener.Close(); } catch { }
            try
            {
                if (_acceptThread != null && _acceptThread.IsAlive)
                {
                    _acceptThread.Join(2000);
                }
            }
            catch { }
        }

        private void AcceptLoop()
        {
            while (_running && _listener != null && _listener.IsListening)
            {
                HttpListenerContext ctx = null;
                try
                {
                    ctx = _listener.GetContext();
                }
                catch (HttpListenerException)
                {
                    if (!_running) break;
                    continue;
                }
                catch (ObjectDisposedException)
                {
                    break;
                }
                catch
                {
                    if (!_running) break;
                    Thread.Sleep(20);
                    continue;
                }

                ThreadPool.QueueUserWorkItem(_ =>
                {
                    try { Handle(ctx); }
                    catch { try { ctx.Response.Abort(); } catch { } }
                });
            }
        }

        private void Handle(HttpListenerContext ctx)
        {
            var req = ctx.Request;
            var res = ctx.Response;
            res.Headers["Cache-Control"] = "no-store";
            res.Headers["X-Content-Type-Options"] = "nosniff";

            string path = (req.Url != null ? req.Url.AbsolutePath : "/") ?? "/";
            string method = (req.HttpMethod ?? "GET").ToUpperInvariant();

            try
            {
                if (method == "GET" && (path == "/" || path == "/health"))
                {
                    WriteJson(res, 200, _worker.BuildHealth());
                    return;
                }

                if (method == "POST" && path == "/liveview/start")
                {
                    bool ok = _worker.StartLiveView();
                    WriteJson(res, ok ? 200 : 503, new Dictionary<string, object>
                    {
                        { "ok", ok },
                        { "liveViewActive", ok },
                    });
                    return;
                }

                if (method == "POST" && path == "/liveview/stop")
                {
                    _worker.StopLiveView();
                    WriteJson(res, 200, new Dictionary<string, object> { { "ok", true } });
                    return;
                }

                if (method == "GET" && (path == "/liveview.jpg" || path == "/liveview.jpeg"))
                {
                    long seq;
                    byte[] jpeg = _worker.GetLatestJpeg(out seq);
                    if (jpeg == null)
                    {
                        res.StatusCode = 204;
                        res.ContentLength64 = 0;
                        res.Close();
                        return;
                    }
                    res.StatusCode = 200;
                    res.ContentType = "image/jpeg";
                    res.Headers["X-Frame-Seq"] = seq.ToString();
                    res.ContentLength64 = jpeg.Length;
                    res.OutputStream.Write(jpeg, 0, jpeg.Length);
                    res.OutputStream.Close();
                    return;
                }

                if (method == "POST" && path == "/capture")
                {
                    string mode = "Capture";
                    try
                    {
                        string q = req.Url != null ? req.Url.Query : "";
                        if (!string.IsNullOrEmpty(q))
                        {
                            string trimmed = q.TrimStart('?');
                            foreach (string part in trimmed.Split('&'))
                            {
                                string[] kv = part.Split(new[] { '=' }, 2);
                                if (kv.Length == 2 &&
                                    string.Equals(Uri.UnescapeDataString(kv[0]), "mode", StringComparison.OrdinalIgnoreCase))
                                {
                                    mode = Uri.UnescapeDataString(kv[1] ?? "Capture");
                                }
                            }
                        }
                    }
                    catch { }

                    if (!string.Equals(mode, "CaptureNoAf", StringComparison.OrdinalIgnoreCase))
                    {
                        mode = "Capture";
                    }

                    try
                    {
                        byte[] jpeg = _worker.CaptureStill(mode, 20000);
                        res.StatusCode = 200;
                        res.ContentType = "image/jpeg";
                        res.ContentLength64 = jpeg.Length;
                        res.OutputStream.Write(jpeg, 0, jpeg.Length);
                        res.OutputStream.Close();
                    }
                    catch (Exception ex)
                    {
                        WriteJson(res, 503, new Dictionary<string, object>
                        {
                            { "ok", false },
                            { "error", ex.Message },
                        });
                    }
                    return;
                }

                WriteJson(res, 404, new Dictionary<string, object>
                {
                    { "ok", false },
                    { "error", "not_found" },
                });
            }
            catch (Exception ex)
            {
                try
                {
                    WriteJson(res, 500, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "error", ex.Message },
                    });
                }
                catch
                {
                    try { res.Abort(); } catch { }
                }
            }
        }

        private static void WriteJson(HttpListenerResponse res, int status, object payload)
        {
            string json = ManualJson(payload);
            byte[] bytes = Encoding.UTF8.GetBytes(json);
            res.StatusCode = status;
            res.ContentType = "application/json; charset=utf-8";
            res.ContentLength64 = bytes.Length;
            res.OutputStream.Write(bytes, 0, bytes.Length);
            res.OutputStream.Close();
        }

        private static string ManualJson(object payload)
        {
            var dict = payload as Dictionary<string, object>;
            if (dict == null) return "{\"ok\":false}";
            var sb = new StringBuilder();
            sb.Append('{');
            bool first = true;
            foreach (var kv in dict)
            {
                if (!first) sb.Append(',');
                first = false;
                sb.Append('"').Append(Escape(kv.Key)).Append('"').Append(':');
                AppendValue(sb, kv.Value);
            }
            sb.Append('}');
            return sb.ToString();
        }

        private static void AppendValue(StringBuilder sb, object value)
        {
            if (value == null)
            {
                sb.Append("null");
                return;
            }
            if (value is bool)
            {
                sb.Append(((bool)value) ? "true" : "false");
                return;
            }
            if (value is byte || value is short || value is int || value is long ||
                value is float || value is double || value is decimal)
            {
                sb.Append(Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture));
                return;
            }
            var list = value as System.Collections.IList;
            if (list != null)
            {
                sb.Append('[');
                for (int i = 0; i < list.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    AppendValue(sb, list[i]);
                }
                sb.Append(']');
                return;
            }
            var nested = value as Dictionary<string, object>;
            if (nested != null)
            {
                sb.Append(ManualJson(nested));
                return;
            }
            sb.Append('"').Append(Escape(Convert.ToString(value) ?? "")).Append('"');
        }

        private static string Escape(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", "\\n").Replace("\r", "\\r");
        }
    }
}
