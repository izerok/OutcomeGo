import { contextBridge, ipcRenderer } from "electron";
import type { ScreenConfirmationWindowPayload } from "../main/host/screen/confirmation";

/** Minimal preload bridge for the high-risk action countdown confirmation window. */
contextBridge.exposeInMainWorld("screenControlConfirm", {
  onRequest: (callback: (payload: ScreenConfirmationWindowPayload | null) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: ScreenConfirmationWindowPayload | null
    ) => callback(payload);
    ipcRenderer.on("screen-control-confirm:request", listener);
    return () => ipcRenderer.removeListener("screen-control-confirm:request", listener);
  },
  ready: () => ipcRenderer.send("screen-control-confirm:ready"),
  respond: (requestId: string, decision: "confirm" | "cancel") =>
    ipcRenderer.send("screen-control-confirm:respond", { requestId, decision }),
});
