import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { T3WorkbenchApp } from "./workbench/T3WorkbenchApp";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <T3WorkbenchApp />
    </StrictMode>,
  );
}
