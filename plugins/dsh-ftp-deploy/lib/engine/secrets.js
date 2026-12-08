/**
 * FTP-jelszavak titkos tárolása.
 *
 * Windows: DPAPI (`CurrentUser`) — a jelszó a bejelentkezett felhasználóhoz
 * kötve titkosított, a fájl ellopása önmagában nem ad jelszót.
 *
 * Linux: AES-256-GCM, a kulcs a titoktár könyvtárában lévő `.ftp-secret.key`
 * (mode 600, a felhasználóhoz kötve). A jelszó a fájlba soha nem kerül
 * olvashatóan, és a naplóba/válaszba sem kerül vissza.
 *
 * A jelszó a PowerShell stdin-jén megy (Windows), így nem látszik a
 * folyamatlistában.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

const isLinux = process.platform === "linux";
const LINUX_MAGIC = Buffer.from("DSHFTP1\0", "binary");
const IV_LEN = 12;
const TAG_LEN = 16;

function runPowerShell(script, stdin) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(err.trim() || `PowerShell kilépési kód: ${code}`));
    });
    if (stdin !== undefined) {
      child.stdin.write(stdin, "utf8");
      child.stdin.end();
    } else {
      child.stdin.end();
    }
  });
}

const psQuote = (value) => JSON.stringify(String(value));

function linuxKey(secretPath) {
  const dir = dirname(secretPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = join(dir, ".ftp-secret.key");
  if (!existsSync(keyPath)) {
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
  }
  chmodSync(keyPath, 0o600);
  const key = readFileSync(keyPath);
  if (key.length !== 32) throw new Error("az FTP-titokkules hossza nem 32 bájt");
  return key;
}

export async function setPassword(secretPath, password) {
  if (isLinux) {
    const key = linuxKey(secretPath);
    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([cipher.update(String(password), "utf8"), cipher.final()]);
    const payload = Buffer.concat([LINUX_MAGIC, iv, cipher.getAuthTag(), body]);
    mkdirSync(dirname(secretPath), { recursive: true, mode: 0o700 });
    writeFileSync(secretPath, payload, { mode: 0o600 });
    chmodSync(secretPath, 0o600);
    return;
  }
  const script = `
Add-Type -AssemblyName System.Security
$plain = [Console]::In.ReadToEnd()
$bytes = [Text.Encoding]::UTF8.GetBytes($plain)
$prot = [Security.Cryptography.ProtectedData]::Protect(
  $bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[IO.File]::WriteAllBytes(${psQuote(secretPath)}, $prot)
`;
  await runPowerShell(script, String(password));
}

export async function getPassword(secretPath) {
  if (!existsSync(secretPath)) return null;
  if (isLinux) {
    try {
      const raw = readFileSync(secretPath);
      if (raw.length < LINUX_MAGIC.length + IV_LEN + TAG_LEN) return null;
      if (!raw.subarray(0, LINUX_MAGIC.length).equals(LINUX_MAGIC)) return null;
      const ivStart = LINUX_MAGIC.length;
      const iv = raw.subarray(ivStart, ivStart + IV_LEN);
      const tag = raw.subarray(ivStart + IV_LEN, ivStart + IV_LEN + TAG_LEN);
      const body = raw.subarray(ivStart + IV_LEN + TAG_LEN);
      const decipher = createDecipheriv("aes-256-gcm", linuxKey(secretPath), iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(body), decipher.final()]);
      const value = plain.toString("utf8");
      return value.length ? value : null;
    } catch {
      return null;
    }
  }
  try {
    const script = `
Add-Type -AssemblyName System.Security
$prot = [IO.File]::ReadAllBytes(${psQuote(secretPath)})
$bytes = [Security.Cryptography.ProtectedData]::Unprotect(
  $prot, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))
`;
    const value = (await runPowerShell(script)).replace(/^\uFEFF/, "");
    return value.length ? value : null;
  } catch {
    return null;
  }
}

export function hasPassword(secretPath) {
  return existsSync(secretPath);
}

export function deletePassword(secretPath) {
  if (existsSync(secretPath)) unlinkSync(secretPath);
}
