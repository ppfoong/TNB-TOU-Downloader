"""
window_place.py
---------------
Size and position that put the app window in the middle of the main screen.

pywebview takes "logical" pixels (before Windows display scaling), while Windows reports the
screen in physical pixels once a program is DPI-aware, so the two are converted here.
"""

from __future__ import annotations

import ctypes
import logging
import sys


def centred(area: tuple[int, int, int, int], scale: float, width: int, height: int) -> dict:
    """width/height/x/y in logical pixels for a window centred in `area` (left, top, right, bottom,
    physical pixels). The window is shrunk if the area is smaller than the wanted size."""
    left, top, right, bottom = (value / scale for value in area)
    width, height = min(width, int(right - left)), min(height, int(bottom - top))
    return {"width": width, "height": height,
            "x": int(left + (right - left - width) / 2), "y": int(top + (bottom - top - height) / 2)}


def window_geometry(width: int, height: int) -> dict:
    """Keyword arguments for webview.create_window. Off Windows, or if the screen cannot be
    measured, only the size is given and the window system chooses the position."""
    if sys.platform == "win32":
        try:
            from ctypes import wintypes

            user32 = ctypes.windll.user32
            user32.SetProcessDPIAware()  # pywebview does this too, but only after we measure
            rect = wintypes.RECT()
            # SPI_GETWORKAREA: the main screen without the taskbar.
            if user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(rect), 0):
                dpi = getattr(user32, "GetDpiForSystem", lambda: 96)()
                return centred((rect.left, rect.top, rect.right, rect.bottom), dpi / 96, width, height)
        except Exception:
            logging.getLogger("tnb").warning("Could not measure the screen.", exc_info=True)
    return {"width": width, "height": height}
