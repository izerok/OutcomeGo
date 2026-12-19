import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ScreenControlOverlayApp } from "./overlay-app";

const root = document.getElementById("screen-control-overlay-root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <ScreenControlOverlayApp />
    </StrictMode>
  );
}
