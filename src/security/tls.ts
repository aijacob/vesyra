import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hostname, networkInterfaces } from "node:os";
import { generate } from "selfsigned";
import { paths } from "../config.js";
import { ensureDir, writeFileAtomic } from "../util.js";

export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal) continue;
      if (a.family === "IPv4") out.push(a.address);
    }
  }
  return out;
}

/** Load the configured cert, or create (once) a self-signed cert covering localhost, this host and its LAN IPs. */
export async function loadTls(certFile?: string, keyFile?: string): Promise<{ cert: string; key: string; selfSigned: boolean }> {
  if (certFile && keyFile) return { cert: readFileSync(certFile, "utf8"), key: readFileSync(keyFile, "utf8"), selfSigned: false };
  const dir = paths.tls();
  ensureDir(dir);
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  if (existsSync(certPath) && existsSync(keyPath)) return { cert: readFileSync(certPath, "utf8"), key: readFileSync(keyPath, "utf8"), selfSigned: true };
  const host = hostname();
  const altNames: Array<{ type: number; value?: string; ip?: string }> = [
    { type: 2, value: "localhost" },
    { type: 2, value: host },
    { type: 2, value: `${host}.local` },
    { type: 7, ip: "127.0.0.1" },
    ...lanAddresses().map((ip) => ({ type: 7, ip })),
  ];
  const pems = await generate([{ name: "commonName", value: "vesyra local" }], {
    keySize: 2048,
    algorithm: "sha256",
    notAfterDate: new Date(Date.now() + 825 * 86_400_000),
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      { name: "subjectAltName", altNames },
    ],
  } as never);
  writeFileAtomic(certPath, pems.cert);
  writeFileAtomic(keyPath, pems.private);
  return { cert: pems.cert, key: pems.private, selfSigned: true };
}
