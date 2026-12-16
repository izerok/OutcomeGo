import { createRoot } from "react-dom/client";
import { ScreenControlConfirmApp } from "./confirm-app";

const root = document.getElementById("screen-control-confirm-root");
if (root) {
  createRoot(root).render(<ScreenControlConfirmApp />);
}
