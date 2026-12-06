// Windows のプロセス単位ループバック（Discord の Go Live が使う方式と同じ API）
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using NAudio.CoreAudioApi;
using NAudio.CoreAudioApi.Interfaces;
using NAudio.Wave;

static class ProcLoop {
  [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IActivateAudioInterfaceCompletionHandler { void ActivateCompleted(IActivateAudioInterfaceAsyncOperation op); }
  [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IActivateAudioInterfaceAsyncOperation { void GetActivateResult(out int hr, [MarshalAs(UnmanagedType.IUnknown)] out object iface); }
  [ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAgileObject { }
  [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
  static extern void ActivateAudioInterfaceAsync([MarshalAs(UnmanagedType.LPWStr)] string path, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, IntPtr prop, IActivateAudioInterfaceCompletionHandler h, out IActivateAudioInterfaceAsyncOperation op);

  class Handler : IActivateAudioInterfaceCompletionHandler, IAgileObject {
    public readonly ManualResetEvent Done = new ManualResetEvent(false);
    public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation op) { Done.Set(); }
  }

  public static int Record(int pid, int sec, string path) {
    var p = Marshal.AllocHGlobal(12);
    Marshal.WriteInt32(p, 0, 1); Marshal.WriteInt32(p, 4, pid); Marshal.WriteInt32(p, 8, 0);
    var pv = Marshal.AllocHGlobal(24);
    for (int i = 0; i < 24; i++) Marshal.WriteByte(pv, i, 0);
    Marshal.WriteInt16(pv, 0, 65); // VT_BLOB
    Marshal.WriteInt32(pv, 8, 12); Marshal.WriteIntPtr(pv, 16, p);
    var h = new Handler();
    ActivateAudioInterfaceAsync(@"VAD\Process_Loopback", new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), pv, h, out var op);
    h.Done.WaitOne(5000);
    op.GetActivateResult(out int hr, out object o);
    if (hr != 0) { Console.WriteLine($"activate hr=0x{hr:X}"); return 3; }
    var ac = new AudioClient((IAudioClient)o);
    var fmt = new WaveFormat(48000, 16, 2);
    ac.Initialize(AudioClientShareMode.Shared, AudioClientStreamFlags.Loopback, 2000000, 0, fmt, Guid.Empty);
    var cc = ac.AudioCaptureClient;
    using var w = new WaveFileWriter(path, fmt);
    ac.Start();
    var end = DateTime.UtcNow.AddSeconds(sec); long frames = 0;
    var buf = new byte[48000 * 4];
    while (DateTime.UtcNow < end) {
      Thread.Sleep(10);
      int n;
      while ((n = cc.GetNextPacketSize()) > 0) {
        var ptr = cc.GetBuffer(out int nf, out AudioClientBufferFlags fl);
        int bytes = nf * 4;
        if ((fl & AudioClientBufferFlags.Silent) != 0) Array.Clear(buf, 0, bytes); else Marshal.Copy(ptr, buf, 0, bytes);
        w.Write(buf, 0, bytes); frames += nf;
        cc.ReleaseBuffer(nf);
      }
    }
    ac.Stop();
    Console.WriteLine($"proc rec {path} frames={frames}");
    return 0;
  }
}
