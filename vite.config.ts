import { defineConfig, loadEnv } from "vite";
import type { UserConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { fileURLToPath } from "url";
import { selectStripePublishableKey } from "./shared/stripeCredentials.ts";
import { classifyClientChunk } from "./scripts/build/client-chunk-classifier.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolveNeonRealtimeUrl(
  mode: string,
  environment: Record<string, string | undefined>,
  fileEnvironment: Record<string, string | undefined>,
): string {
  return (
    environment.VITE_NEON_REALTIME_URL?.trim() ||
    environment.NEON_REALTIME_URL?.trim() ||
    (mode === "development" ? fileEnvironment.NEON_REALTIME_URL?.trim() : "") ||
    ""
  );
}

export function createClientViteConfig(mode: string): UserConfig {
  const stripePublishableKey =
    selectStripePublishableKey(process.env, mode === "production") ?? "";
  // A local linked test branch may be read from .env.local only in development.
  // Production must receive its own explicit URL or keep the existing fallback.
  const fileEnvironment =
    mode === "development" ? loadEnv(mode, __dirname, "") : {};
  const neonRealtimeUrl = resolveNeonRealtimeUrl(
    mode,
    process.env,
    fileEnvironment,
  );

  const config: UserConfig = {
  base: "/",
  plugins: [react(), tailwindcss()],
  define: {
    "import.meta.env.VITE_STRIPE_PUBLIC_KEY": JSON.stringify(stripePublishableKey),
    "import.meta.env.VITE_NEON_REALTIME_URL": JSON.stringify(neonRealtimeUrl),
    // The registered copyright agent's details, shown on the /dmca page.
    "import.meta.env.VITE_DMCA_AGENT_CONTACT": JSON.stringify(process.env.DMCA_AGENT_CONTACT?.trim() ?? ""),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "client", "src"),
      "@shared": path.resolve(__dirname, "shared"),
      "@assets": path.resolve(__dirname, "attached_assets"),
      "@plugins": path.resolve(__dirname, "built-in plugins dsp"),
    },
    dedupe: ["react", "react-dom"],
  },
  root: path.resolve(__dirname, "client"),
  build: {
    outDir: path.resolve(__dirname, "dist/public"),
    emptyOutDir: true,
    target: "esnext",
      minify: "oxc",
    cssMinify: true,
    sourcemap: false,
    cssCodeSplit: true,
    // Skip per-file gzip size reporting during build — saves 2-3s per build.
    // Actual brotli+gzip is still done by script/build.ts after Vite finishes.
    reportCompressedSize: false,
    // Inline assets smaller than 8 kB (icons, tiny SVGs) directly into the JS/CSS
    // bundle to eliminate extra round-trips on first load.
    assetsInlineLimit: 8192,
    rolldownOptions: {
      output: {
          charset: "utf8",
        chunkFileNames: "assets/[name]-[hash].js",
        entryFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash].[ext]",
        codeSplitting: {
          groups: [
            {
                debugName: "main-client-feature-and-vendor-chunks",
              name: classifyClientChunk,
              includeDependenciesRecursively: false,
            },
          ],
        },
      },
    },
    chunkSizeWarningLimit: 1000,
    modulePreload: {
      polyfill: false,
      resolveDependencies(_filename, deps) {
        // Never eagerly preload heavy or rarely-needed chunks — let them load
        // on demand when the relevant route or feature is first accessed.
        const HEAVY = [
          "studio",
          "vendor-charts",
          "vendor-audio-engine",
          "vendor-canvas",
          "vendor-icons",
          "vendor-forms",
          "vendor-animation",
          "jspdf",
          "html2canvas",
          "index.es",
        ];
        return deps.filter((dep) => !HEAVY.some((h) => dep.includes(h)));
      },
    },
  },
  server: {
    host: "0.0.0.0",
    port: 5000,
    // Accept only this machine's preview hostname(s) when supplied. A
    // wildcard would let any Host header reach the dev server (DNS rebinding).
    allowedHosts: Array.from(
      new Set(
        [
          process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS ?? "",
          process.env.REPLIT_DEV_DOMAIN ?? "",
          process.env.REPLIT_DOMAINS ?? "",
        ]
          .join(",")
          .split(",")
          .map((host) => host.trim())
          .filter(Boolean)
          .concat(["localhost", "127.0.0.1"]),
      ),
    ),

    fs: {
      strict: false,
      allow: [__dirname],
      deny: ["**/.*"],
    },
    // Pre-transform critical source files at startup so the dep optimizer
    // finishes before the browser's first requests arrive, eliminating the
    // brief 504-storm that occurs when the optimizer is still running and the
    // browser hits a dep that isn't cached yet (e.g. after vite.config changes).
    warmup: {
      clientFiles: [
        "./src/main.tsx",
        "./src/App.tsx",
        "./src/components/ui/dialog.tsx",
        "./src/components/ui/toast.tsx",
        "./src/components/ui/toaster.tsx",
        "./src/components/auth/AuthProvider.tsx",
      ],
    },
  },
  optimizeDeps: {
    include: [
      // Core React
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
      // Routing / data fetching
      "wouter",
      "@tanstack/react-query",
      // UI primitives — pre-bundling avoids per-request transforms in dev
      "lucide-react",
      "@radix-ui/react-dialog",
      "@radix-ui/react-dropdown-menu",
      "@radix-ui/react-select",
      "@radix-ui/react-tabs",
      "@radix-ui/react-tooltip",
      "@radix-ui/react-popover",
      "@radix-ui/react-switch",
      "@radix-ui/react-slider",
      "@radix-ui/react-progress",
      "@radix-ui/react-scroll-area",
      "@radix-ui/react-avatar",
      "@radix-ui/react-separator",
      "@radix-ui/react-label",
      "@radix-ui/react-checkbox",
      "@radix-ui/react-accordion",
      "@radix-ui/react-collapsible",
      "@radix-ui/react-alert-dialog",
      // Animation
      "framer-motion",
      // State / i18n
      "zustand",
      "i18next",
      "react-i18next",
      // Forms
      "react-hook-form",
      "@hookform/resolvers",
      // Utils — bundled once, not re-parsed per import
      "zod",
      "date-fns",
      "clsx",
      "class-variance-authority",
      "tailwind-merge",
      // Charts (heavy but frequently used)
      "recharts",
    ],
    // Exclude server-only or native packages from browser pre-bundling
    exclude: ["@tensorflow/tfjs-node", "sharp", "bcrypt", "pg", "drizzle-orm"],
  },
  };
  return config;
}

export default defineConfig(({ mode }) => createClientViteConfig(mode));
