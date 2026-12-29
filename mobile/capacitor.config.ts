import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.myke.mobile",
  appName: "myke",
  webDir: "dist",
  android: {
    allowMixedContent: true,
    backgroundColor: "#121418",
  },
};

export default config;
