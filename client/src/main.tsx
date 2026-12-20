import React from "react";
import ReactDOM from "react-dom/client";
import { installGlobalApiFetch } from "./lib/installApiFetch";
import { QueryClientProvider } from "@tanstack/react-query";

// Apply platform-wide same-origin /api/ fetch reliability (credentials, JWT fallback,
// CSRF bootstrap/retry, transient GET retry) before any component or query runs.
installGlobalApiFetch();
import { queryClient } from "./lib/queryClient";
import { AuthProvider } from "@/components/auth/AuthProvider";
import { ThemeProvider } from "@/contexts/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { OfflineProvider } from "@/components/offline/OfflineProvider";
import { AccountPersistenceBoundary } from "@/components/offline/AccountPersistenceBoundary";
import { WorkerUpdatePrompt } from "@/components/offline/WorkerUpdatePrompt";
import App from "./App";
import "./index.css";
import "./i18n/config";
import { reportWebVitals } from "./lib/reportWebVitals";

// Initialize Sentry client-side error tracking.
// VITE_SENTRY_DSN must be set to the same value as the server-side SENTRY_DSN secret.
const sentryDsn = import.meta.env.VITE_SENTRY_DSN as string | undefined;
if (sentryDsn) {
  const initializeSentry = () => {
    void import("@sentry/react")
      .then(({ init }) => {
        init({
          dsn: sentryDsn,
          environment: import.meta.env.MODE ?? "development",
          tracesSampleRate: import.meta.env.PROD ? 0.1 : 0,
          replaysSessionSampleRate: 0,
          replaysOnErrorSampleRate: import.meta.env.PROD ? 0.5 : 0,
          beforeSend(event) {
            // Drop ResizeObserver noise
            if (
              event.exception?.values?.some((v) =>
                v.value?.includes("ResizeObserver loop"),
              )
            )
              return null;
            return event;
          },
        });
      })
      .catch(() => {
        console.warn("[Sentry] Deferred initialization failed");
      });
  };

  // Error reporting is optional telemetry. Initialize after initial HTML and
  // hydration have had time to paint so its SDK cannot compete with first paint.
  const deferSentryUntilAfterInitialPaint = () => {
    const idleWindow = window as Window & {
      requestIdleCallback?: (
        callback: () => void,
        options?: { timeout: number },
      ) => number;
    };
    if (idleWindow.requestIdleCallback) {
      idleWindow.requestIdleCallback(initializeSentry, { timeout: 5000 });
    } else {
      window.setTimeout(initializeSentry, 2000);
    }
  };
  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      deferSentryUntilAfterInitialPaint,
      { once: true },
    );
  } else {
    deferSentryUntilAfterInitialPaint();
  }
}

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("Failed to find the root element");
}

const root = ReactDOM.createRoot(rootElement);

// Report Core Web Vitals (CLS / INP / LCP / FCP / TTFB) to /api/metrics/web-vitals.
// Uses sendBeacon when available so reports survive page unload.
reportWebVitals();

// Register the service worker for offline support and background sync.
// Run only in browsers that support it; errors are non-fatal.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then((registration) => {
        const announce = () => {
          if (registration.waiting && navigator.serviceWorker.controller) {
            window.dispatchEvent(new CustomEvent("sw-update-available", { detail: registration.waiting }));
          }
        };
        announce();
        registration.addEventListener("updatefound", () => {
          registration.installing?.addEventListener("statechange", announce);
        });
        // Trigger an update check whenever the page gains focus.
        registration.update().catch(() => {});
      })
      .catch((err) => {
        // SW registration failure is non-fatal — the app still works online.
        console.warn("[SW] Registration failed:", err);
      });
  });
}

root.render(
  <React.StrictMode>
    <ErrorBoundary>
      <ThemeProvider>
        <WorkerUpdatePrompt />
        {/* OfflineProvider wraps the ENTIRE platform — auth, query cache,
            tooltips, and all of App — so every layer can read isOnline /
            isOffline / pending-sync state via useOffline(). */}
        <OfflineProvider showToasts={true} autoSync={true}>
          <QueryClientProvider client={queryClient}>
            <AuthProvider>
              <AccountPersistenceBoundary>
                <TooltipProvider>
                  <App />
                </TooltipProvider>
              </AccountPersistenceBoundary>
            </AuthProvider>
          </QueryClientProvider>
        </OfflineProvider>
      </ThemeProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
