import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import "./styles/app.css";
import "./styles/theme.css";
import { App } from "./App";
import { initTheme } from "./lib/theme";
import { AuthProvider } from "./lib/auth";
import { ToastProvider } from "./components/Toast";
import { IconSprite } from "./components/Icons";

// A data router (rather than <BrowserRouter>) so pages can ask before leaving with unsaved changes (useBlocker).
// Every path goes to <App>, which keeps declaring the routes with <Routes> as before.
const router = createBrowserRouter([
  {
    path: "*",
    element: (
      <AuthProvider>
        <ToastProvider>
          <App />
        </ToastProvider>
      </AuthProvider>
    ),
  },
]);

// After a redeploy, a tab opened earlier asks for page scripts that no longer exist (each build names them anew).
// Reload once to get the new version; not again within a minute, so a real outage can't cause a reload loop.
window.addEventListener("vite:preloadError", (event) => {
  const key = "reloadedForNewVersion";
  try {
    const last = Number(sessionStorage.getItem(key) || 0);
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem(key, String(Date.now()));
  } catch {
    return; // no sessionStorage: can't guard against a loop, so don't reload
  }
  event.preventDefault();
  window.location.reload();
});

initTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <IconSprite />
    <RouterProvider router={router} />
  </StrictMode>,
);
