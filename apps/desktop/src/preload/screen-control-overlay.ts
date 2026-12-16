import { contextBridge, ipcRenderer } from "electron";
import type { ScreenControlOverlayPayload } from "../main/host/screen/overlay";

/** Minimal preload bridge for the always-on-top screen control indicator banner. */
contextBridge.exposeInMainWorld("screenControlOverlay", {
  onState: (callback: (payload: ScreenControlOverlayPayload) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: ScreenControlOverlayPayload
    ) => callback(payload);
    ipcRenderer.on("screen-control-overlay:state", listener);
    return () => ipcRenderer.removeListener("screen-control-overlay:state", listener);
  },
  ready: () => ipcRenderer.send("screen-control-overlay:ready"),
  stop: () => ipcRenderer.send("screen-control-overlay:stop"),
  resume: () => ipcRenderer.send("screen-control-overlay:resume"),
});
