import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Native shell config for VendU — MAIN build.
 * Copy this to the project root as `capacitor.config.ts` when you set up Capacitor
 * locally (see native/CAPACITOR.md).
 */
const config: CapacitorConfig = {
  appId: "app.vendu.mobile",
  appName: "VendU",
  webDir: "public/main",
  server: {
    androidScheme: "https",
    cleartext: false,
    allowNavigation: [],
  },
  ios: {
    contentInset: "never",
    limitsNavigationsToAppBoundDomains: true,
  },
  android: {
    allowMixedContent: false,
  },
};

export default config;
