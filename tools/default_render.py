"""Windows の既定の出力機器（本人が聞いている機器）の ID を返す。OBS のモニター先 ID と同じ形式（{0.0.0.00000000}.{GUID}）。

使い方: py -3 -I tools/default_render.py [--cable]
引数なし: {"console": "...", "multimedia": "...", "communications": "..."}（取れない役割は null）。
--cable: 稼働中の VB-CABLE が1組なら {renderId, captureId, name, listen}。値は保存しない。
"""
import ctypes
import json
import sys
from ctypes import POINTER, byref, c_uint32, c_void_p, c_wchar_p

ole32 = ctypes.OleDLL("ole32")
# CoTaskMemFree は値を返さない。OleDLL 経由だと戻り値のごみを HRESULT と読んで、ときどき OSError を投げる（11/25 に声が止まった原因）
_free = ctypes.WinDLL("ole32").CoTaskMemFree
_free.restype = None
_free.argtypes = [c_void_p]


def mem_free(p):
    addr = ctypes.cast(p, c_void_p).value
    if addr:
        _free(addr)


class GUID(ctypes.Structure):
    _fields_ = [("d1", c_uint32), ("d2", ctypes.c_uint16), ("d3", ctypes.c_uint16), ("d4", ctypes.c_ubyte * 8)]


class PropertyKey(ctypes.Structure):
    _fields_ = [("fmtid", GUID), ("pid", c_uint32)]


class PropertyValue(ctypes.Union):
    _fields_ = [("text", c_wchar_p), ("boolean", ctypes.c_int16), ("storage", ctypes.c_uint64 * 2)]


class PropVariant(ctypes.Structure):
    _fields_ = [("vt", ctypes.c_uint16), ("reserved", ctypes.c_uint16 * 3), ("value", PropertyValue)]


def guid(s):
    g = GUID()
    ole32.CLSIDFromString(c_wchar_p("{" + s + "}"), byref(g))
    return g


def vcall(obj, index, restype, *argtypes):
    vtbl = ctypes.cast(obj, POINTER(POINTER(c_void_p))).contents
    return ctypes.WINFUNCTYPE(restype, c_void_p, *argtypes)(vtbl[index])


def property_value(store, fmtid, pid, *, empty=None):
    key = PropertyKey(guid(fmtid), pid)
    value = PropVariant()
    try:
        vcall(store, 5, ctypes.HRESULT, POINTER(PropertyKey), POINTER(PropVariant))(store, byref(key), byref(value))
        if value.vt == 0:  # VT_EMPTY
            return empty
        if value.vt == 31:  # VT_LPWSTR
            return value.value.text
        if value.vt == 11:  # VT_BOOL
            return {0: False, -1: True}.get(value.value.boolean)
        return None
    finally:
        ole32.PropVariantClear(byref(value))


def cable_endpoints(enum, direction):
    # eRender/eCapture, DEVICE_STATE_ACTIVE. The normal cable has one endpoint for each direction.
    name = "CABLE Input" if direction == 0 else "CABLE Output"
    vendor = "VB-Audio Virtual Cable"
    collection = c_void_p()
    vcall(enum, 3, ctypes.HRESULT, ctypes.c_int, c_uint32, POINTER(c_void_p))(enum, direction, 1, byref(collection))
    matches = []
    try:
        count = c_uint32()
        vcall(collection, 3, ctypes.HRESULT, POINTER(c_uint32))(collection, byref(count))
        for index in range(count.value):
            dev = c_void_p()
            store = c_void_p()
            identifier = c_wchar_p()
            try:
                vcall(collection, 4, ctypes.HRESULT, c_uint32, POINTER(c_void_p))(collection, index, byref(dev))
                vcall(dev, 4, ctypes.HRESULT, c_uint32, POINTER(c_void_p))(dev, 0, byref(store))  # STGM_READ
                friendly = property_value(store, "a45c254e-df1c-4efd-8020-67d146a850e0", 14)
                if friendly != f"{name} ({vendor})":
                    continue
                if property_value(store, "026e516e-b814-414b-83cd-856d6fef4822", 2) != vendor:
                    continue
                vcall(dev, 5, ctypes.HRESULT, POINTER(c_wchar_p))(dev, byref(identifier))
                # Windows Sound's 'Listen to this device' flag is only relevant to capture.
                listen = None
                if direction == 1:
                    # No Listen setting on a new endpoint means Windows does not play it back.
                    listen = property_value(store, "24dbb0fc-9311-4b3d-9cf0-18ff155639d4", 1, empty=False)
                matches.append({"id": identifier.value, "name": friendly, "listen": listen})
            finally:
                mem_free(identifier)
                if store:
                    vcall(store, 2, c_uint32)(store)
                if dev:
                    vcall(dev, 2, c_uint32)(dev)
    finally:
        vcall(collection, 2, c_uint32)(collection)
    return matches


def cable_route(enum):
    render = cable_endpoints(enum, 0)
    capture = cable_endpoints(enum, 1)
    if len(render) != 1 or len(capture) != 1:
        return None
    output, input_device = render[0], capture[0]
    if output["id"] in default_routes(enum).values() or input_device["id"] in default_routes(enum, 1).values():
        return None
    return {"renderId": output["id"], "captureId": input_device["id"], "name": output["name"], "listen": input_device["listen"]}


def main():
    ole32.CoInitializeEx(None, 0)
    enum = c_void_p()
    ole32.CoCreateInstance(byref(guid("BCDE0395-E52F-467C-8E3D-C4579291692E")), None, 1 | 4,
                           byref(guid("A95664D2-9614-4F35-A746-DE8DB63617E6")), byref(enum))
    try:
        print(json.dumps(cable_route(enum) if sys.argv[1:] == ["--cable"] else default_routes(enum)))
    finally:
        vcall(enum, 2, c_uint32)(enum)
        ole32.CoUninitialize()


def default_routes(enum, direction=0):
    out = {}
    for name, role in (("console", 0), ("multimedia", 1), ("communications", 2)):
        dev = c_void_p()
        try:
            vcall(enum, 4, ctypes.HRESULT, ctypes.c_int, ctypes.c_int, POINTER(c_void_p))(enum, direction, role, byref(dev))
            pid = c_wchar_p()
            vcall(dev, 5, ctypes.HRESULT, POINTER(c_wchar_p))(dev, byref(pid))
            out[name] = pid.value
            mem_free(pid)
            vcall(dev, 2, c_uint32)(dev)
        except OSError:
            out[name] = None
    return out


if __name__ == "__main__":
    main()
