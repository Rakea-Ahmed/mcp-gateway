import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { GatewayError } from "./registry/workspace.js";

// Agent tokens are stored AES-256-GCM-sealed, keyed by SECRETS_KEY.
// Format: base64(iv).base64(tag).base64(ciphertext)
export function seal(plaintext: string): string {
  const key = keyBytes();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${iv.toString("base64")}.${cipher.getAuthTag().toString("base64")}.${ct.toString("base64")}`;
}

export function open(sealed: string): string {
  const [iv, tag, ct] = sealed.split(".").map((s) => Buffer.from(s, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", keyBytes(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

function keyBytes(): Buffer {
  const k = process.env.SECRETS_KEY;
  if (!k) throw new GatewayError("SECRETS_KEY is not set; cannot store/read agent tokens", "BAD_INPUT");
  return createHash("sha256").update(k).digest();
}
