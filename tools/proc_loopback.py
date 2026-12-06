"""指定プロセス（とその子）が鳴らしている音だけを録り、最大音量を dBFS で返す。

Windows 10 2004+ のプロセス単位ループバック（ActivateAudioInterfaceAsync + VAD\\Process_Loopback）。
Discord の Go Live がウィンドウ共有のときにアプリの音を取る方式と同じ API。
使い方: py -3 -I tools/proc_loopback.py <pid|default> <秒> [out.wav]（default は既定の出力機器のループバック）
出力（1行 JSON）: {"pid":..,"frames":..,"peak_dbfs":..,"rms_dbfs":..}
"""
import ctypes
import json
import math
import struct
import sys
import threading
import time
import wave
from ctypes import POINTER, byref, c_int16, c_uint32, c_ulong, c_void_p, wintypes

ole32 = ctypes.OleDLL("ole32")
mmdevapi = ctypes.OleDLL("Mmdevapi")


class GUID(ctypes.Structure):
    _fields_ = [("d1", c_uint32), ("d2", ctypes.c_uint16), ("d3", ctypes.c_uint16), ("d4", ctypes.c_ubyte * 8)]


def guid(s):
    g = GUID()
    ole32.CLSIDFromString(ctypes.c_wchar_p("{" + s + "}"), byref(g))
    return g


IID_IUnknown = guid("00000000-0000-0000-C000-000000000046")
IID_Handler = guid("41D949AB-9862-444A-80F6-C261334DA5EB")
IID_Agile = guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90")
IID_IAudioClient = guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")
IID_IAudioCaptureClient = guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317")


def same(a, b):
    return bytes(a) == bytes(b)


# --- 完了通知を受ける最小の COM オブジェクト（IUnknown + ActivateCompleted、IAgileObject も名乗る） ---
QI = ctypes.WINFUNCTYPE(ctypes.HRESULT, c_void_p, POINTER(GUID), POINTER(c_void_p))
REF = ctypes.WINFUNCTYPE(c_ulong, c_void_p)
DONE = ctypes.WINFUNCTYPE(ctypes.HRESULT, c_void_p, c_void_p)
done_evt = threading.Event()


class Vtbl(ctypes.Structure):
    _fields_ = [("qi", QI), ("addref", REF), ("release", REF), ("done", DONE)]


class Obj(ctypes.Structure):
    _fields_ = [("vtbl", POINTER(Vtbl))]


def _qi(this, riid, ppv):
    r = riid.contents
    if same(r, IID_IUnknown) or same(r, IID_Handler) or same(r, IID_Agile):
        ppv[0] = this
        return 0
    ppv[0] = None
    return 0x80004002  # E_NOINTERFACE


_vt = Vtbl(QI(_qi), REF(lambda this: 1), REF(lambda this: 1), DONE(lambda this, op: (done_evt.set(), 0)[1]))
_handler = Obj(ctypes.pointer(_vt))


def vcall(obj, index, restype, *args, argtypes=()):
    vt = ctypes.cast(obj, POINTER(POINTER(c_void_p))).contents
    fn = ctypes.WINFUNCTYPE(restype, c_void_p, *argtypes)(vt[index])
    return fn(obj, *args)


class BLOB(ctypes.Structure):
    _fields_ = [("cb", c_ulong), ("p", c_void_p)]


class PROPVARIANT(ctypes.Structure):
    _fields_ = [("vt", ctypes.c_ushort), ("r1", ctypes.c_ushort), ("r2", ctypes.c_ushort), ("r3", ctypes.c_ushort), ("blob", BLOB)]


class WAVEFORMATEX(ctypes.Structure):
    _fields_ = [("wFormatTag", ctypes.c_ushort), ("nChannels", ctypes.c_ushort), ("nSamplesPerSec", c_uint32),
                ("nAvgBytesPerSec", c_uint32), ("nBlockAlign", ctypes.c_ushort), ("wBitsPerSample", ctypes.c_ushort), ("cbSize", ctypes.c_ushort)]


def default_endpoint_client():
    """既定の出力機器（本人の耳に届く側）の IAudioClient"""
    clsid = guid("BCDE0395-E52F-467C-8E3D-C4579291692E")
    iid_enum = guid("A95664D2-9614-4F35-A746-DE8DB63617E6")
    en = c_void_p()
    ole32.CoCreateInstance(byref(clsid), None, 23, byref(iid_enum), byref(en))
    dev = c_void_p()
    vcall(en, 4, ctypes.HRESULT, 0, 1, byref(dev), argtypes=(ctypes.c_int, ctypes.c_int, POINTER(c_void_p)))  # GetDefaultAudioEndpoint(eRender, eMultimedia)
    client = c_void_p()
    vcall(dev, 3, ctypes.HRESULT, byref(IID_IAudioClient), 23, None, byref(client), argtypes=(POINTER(GUID), c_uint32, c_void_p, POINTER(c_void_p)))
    return client


def tone_db(samples, hz=1000.0, rate=48000):
    """Goertzel で hz の成分だけの振幅を dBFS で返す（左チャンネル）"""
    x = samples[0::2]
    n = len(x)
    if n == 0:
        return -120.0
    k = 2 * math.cos(2 * math.pi * hz / rate)
    s1 = s2 = 0.0
    for v in x:
        s0 = v + k * s1 - s2
        s2, s1 = s1, s0
    power = s1 * s1 + s2 * s2 - k * s1 * s2
    amp = 2 * math.sqrt(max(power, 0)) / n
    return round(20 * math.log10(amp / 32768), 1) if amp > 0 else -120.0


def main():
    target, sec = sys.argv[1], float(sys.argv[2])
    out = sys.argv[3] if len(sys.argv) > 3 else None
    ole32.CoInitializeEx(None, 0)  # MTA
    if target == "default":
        client = default_endpoint_client()
        return capture(client, "default", sec, out)
    pid = int(target)
    params = (ctypes.c_byte * 12)()
    struct.pack_into("<IIi", params, 0, 1, pid, 0)  # PROCESS_LOOPBACK, pid, INCLUDE_TARGET_PROCESS_TREE
    pv = PROPVARIANT()
    pv.vt = 65  # VT_BLOB
    pv.blob.cb = 12
    pv.blob.p = ctypes.cast(params, c_void_p)
    op = c_void_p()
    mmdevapi.ActivateAudioInterfaceAsync(ctypes.c_wchar_p("VAD\\Process_Loopback"), byref(IID_IAudioClient), byref(pv), byref(_handler), byref(op))
    if not done_evt.wait(5):
        raise SystemExit("activation timeout")
    hr = ctypes.HRESULT()
    client = c_void_p()
    # IActivateAudioInterfaceAsyncOperation::GetActivateResult (index 3)
    vcall(op, 3, ctypes.HRESULT, byref(c_ulong()), byref(client), argtypes=(POINTER(c_ulong), POINTER(c_void_p)))
    if not client:
        raise SystemExit("activation failed")
    return capture(client, pid, sec, out)


def capture(client, pid, sec, out):
    fmt = WAVEFORMATEX(1, 2, 48000, 48000 * 4, 4, 16, 0)
    # IAudioClient::Initialize(shareMode=0 shared, flags=LOOPBACK|AUTOCONVERTPCM, 200ms, 0, fmt, NULL)
    vcall(client, 3, ctypes.HRESULT, 0, 0x00020000 | 0x80000000, ctypes.c_longlong(2_000_000), ctypes.c_longlong(0), byref(fmt), None,
          argtypes=(ctypes.c_int, c_uint32, ctypes.c_longlong, ctypes.c_longlong, POINTER(WAVEFORMATEX), c_void_p))
    cap = c_void_p()
    vcall(client, 14, ctypes.HRESULT, byref(IID_IAudioCaptureClient), byref(cap), argtypes=(POINTER(GUID), POINTER(c_void_p)))
    vcall(client, 10, ctypes.HRESULT)  # Start
    pcm = bytearray()
    end = time.monotonic() + sec
    while time.monotonic() < end:
        time.sleep(0.01)
        while True:
            n = c_uint32()
            vcall(cap, 5, ctypes.HRESULT, byref(n), argtypes=(POINTER(c_uint32),))  # GetNextPacketSize
            if n.value == 0:
                break
            data = c_void_p()
            frames = c_uint32()
            flags = c_uint32()
            vcall(cap, 3, ctypes.HRESULT, byref(data), byref(frames), byref(flags), None, None,
                  argtypes=(POINTER(c_void_p), POINTER(c_uint32), POINTER(c_uint32), c_void_p, c_void_p))
            nbytes = frames.value * 4
            if flags.value & 0x2 or not data:  # SILENT
                pcm += bytes(nbytes)
            else:
                pcm += ctypes.string_at(data, nbytes)
            vcall(cap, 4, ctypes.HRESULT, frames, argtypes=(c_uint32,))  # ReleaseBuffer
    vcall(client, 11, ctypes.HRESULT)  # Stop
    samples = struct.unpack(f"<{len(pcm) // 2}h", bytes(pcm)) if pcm else ()
    peak = max((abs(s) for s in samples), default=0)
    rms = math.sqrt(sum(s * s for s in samples) / len(samples)) if samples else 0
    db = lambda x: round(20 * math.log10(x / 32768), 1) if x > 0 else -120.0
    if out:
        with wave.open(out, "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(48000)
            w.writeframes(bytes(pcm))
    print(json.dumps({"pid": pid, "frames": len(pcm) // 4, "peak_dbfs": db(peak), "rms_dbfs": db(rms), "tone1k_dbfs": tone_db(samples)}))


if __name__ == "__main__":
    main()
