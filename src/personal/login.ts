import { spawn } from "node:child_process";
import path from "node:path";
import { LoginQRCallbackEventType, Zalo } from "zca-js";
import { config, writeSecretFile } from "../config.js";

function openFile(file: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(cmd, [file], { detached: true, stdio: "ignore" }).unref();
  } catch {
    /* the path is printed anyway */
  }
}

/** Interactive QR login: saves credentials the MCP server reuses. */
export async function personalLogin(): Promise<void> {
  const qrPath = path.join(config.dataDir, "qr.png");
  const zalo = new Zalo({ checkUpdate: false, logging: false });
  let saved = false;

  console.log("Zalo personal login (unofficial API: your account may be locked by Zalo; use at your own risk).\n");

  const api = await zalo.loginQR({ qrPath }, async (event) => {
    switch (event.type) {
      case LoginQRCallbackEventType.QRCodeGenerated:
        await event.actions.saveToFile(qrPath);
        console.log(`QR code saved to ${qrPath}`);
        console.log("Open the Zalo app on your phone → QR scanner, and scan it.");
        openFile(qrPath);
        break;
      case LoginQRCallbackEventType.QRCodeExpired:
        console.log("QR code expired, generating a new one...");
        event.actions.retry();
        break;
      case LoginQRCallbackEventType.QRCodeScanned:
        console.log(`Scanned by ${event.data.display_name}. Confirm the login on your phone.`);
        break;
      case LoginQRCallbackEventType.QRCodeDeclined:
        console.log("Login declined on the phone.");
        event.actions.abort();
        break;
      case LoginQRCallbackEventType.GotLoginInfo:
        writeSecretFile(config.personal.credentialsPath, {
          imei: event.data.imei,
          cookie: event.data.cookie,
          userAgent: event.data.userAgent,
          savedAt: new Date().toISOString(),
        });
        saved = true;
        break;
    }
  });

  if (!api || !saved) throw new Error("Login did not complete.");
  const me = await api.fetchAccountInfo();
  console.log(`\nLogged in as ${me.profile.displayName} (${api.getOwnId()}).`);
  console.log(`Credentials saved to ${config.personal.credentialsPath} (keep this file private).`);
  process.exit(0);
}
