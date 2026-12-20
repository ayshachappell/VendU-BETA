import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Native shell config for VendU — BETA build (separate store listing).
 * Use this in a second checkout/branch so Main and Beta stay separate apps.
 */
const config: CapacitorConfig = {
  appId: "com.integroservicegroup.venduapp",
  appName: "VendU Beta",
  webDir: "public/beta",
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
