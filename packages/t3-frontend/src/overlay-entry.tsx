import { mountT3DesktopOverlay } from "./bridge/t3DesktopOverlay";

function boot(): void {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      mountT3DesktopOverlay();
    });
  } else {
    mountT3DesktopOverlay();
  }
}

boot();
