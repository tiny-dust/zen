import { Capacitor } from "@capacitor/core";
import { SecureStoragePlugin } from "capacitor-secure-storage-plugin";
import { readPairing } from "./useRemote";

const key = "zen.remote.pairing";

export const pairingStore = {
  async load() {
    if (!Capacitor.isNativePlatform()) return null;
    const { value } = await SecureStoragePlugin.get({ key }).catch(() => ({ value: "" }));
    try { return readPairing(JSON.parse(value)); } catch { return null; }
  },
  async save(pairing: NonNullable<ReturnType<typeof readPairing>>) {
    if (!Capacitor.isNativePlatform()) throw new Error("请在 Vela 手机 App 内配对。");
    await SecureStoragePlugin.set({ key, value: JSON.stringify(pairing) });
  },
  async remove() {
    if (Capacitor.isNativePlatform()) await SecureStoragePlugin.remove({ key });
  },
};
