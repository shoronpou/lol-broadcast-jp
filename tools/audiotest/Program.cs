// 音の経路の実測用。list / tone / proc / loop / mute
using System;
using System.Linq;
using System.Threading;
using NAudio.CoreAudioApi;
using NAudio.Wave;
using NAudio.Wave.SampleProviders;

class P {
  static MMDevice Dev(string id) {
    var en = new MMDeviceEnumerator();
    if (id == "default") return en.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
    return en.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active).First(d => d.ID == id || d.FriendlyName.Contains(id));
  }
  static int Main(string[] a) {
    Console.OutputEncoding = System.Text.Encoding.UTF8;
    switch (a[0]) {
      case "list": {
        var en = new MMDeviceEnumerator();
        var def = en.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia).ID;
        var com = en.GetDefaultAudioEndpoint(DataFlow.Render, Role.Communications).ID;
        foreach (var d in en.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
          Console.WriteLine($"{(d.ID == def ? "DEFAULT " : "")}{(d.ID == com ? "COMM " : "")}| {d.FriendlyName} | vol={d.AudioEndpointVolume.MasterVolumeLevelScalar:F2} mute={d.AudioEndpointVolume.Mute} | {d.ID}");
        return 0;
      }
      case "tone": { // tone <dev> <sec> <hz>
        var dev = Dev(a[1]); int sec = int.Parse(a[2]); float hz = float.Parse(a[3]);
        var sig = new SignalGenerator(48000, 2) { Frequency = hz, Gain = 0.3, Type = SignalGeneratorType.Sin };
        using var o = new WasapiOut(dev, AudioClientShareMode.Shared, false, 50);
        o.Init(sig.Take(TimeSpan.FromSeconds(sec)));
        Console.WriteLine($"tone pid={Environment.ProcessId} dev={dev.FriendlyName}");
        o.Play(); while (o.PlaybackState == PlaybackState.Playing) Thread.Sleep(50);
        return 0;
      }
      case "proc": { // proc <pid> <sec> <out.wav>
        int pid = int.Parse(a[1]); int sec = int.Parse(a[2]);
        return ProcLoop.Record(pid, sec, a[3]);
      }
      case "loop": { // loop <dev> <sec> <out.wav>
        var cap = new WasapiLoopbackCapture(Dev(a[1]));
        return Rec(cap, int.Parse(a[2]), a[3]);
      }
      case "mute": { // mute <dev> <0|1>
        var d = Dev(a[1]); d.AudioEndpointVolume.Mute = a[2] == "1"; Console.WriteLine($"{d.FriendlyName} mute={d.AudioEndpointVolume.Mute}"); return 0;
      }
    }
    return 2;
  }
  static int Rec(IWaveIn cap, int sec, string path) {
    var w = new WaveFileWriter(path, cap.WaveFormat);
    long bytes = 0;
    cap.DataAvailable += (s, e) => { w.Write(e.Buffer, 0, e.BytesRecorded); bytes += e.BytesRecorded; };
    cap.StartRecording(); Thread.Sleep(sec * 1000); cap.StopRecording(); Thread.Sleep(200); w.Dispose();
    Console.WriteLine($"rec {path} bytes={bytes} fmt={cap.WaveFormat}");
    return 0;
  }
}
