import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, verify } from "node:crypto";

export function pushDevice() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = privateKey.export({ format: "jwk" });
  const publicBytes = Buffer.concat([Buffer.from([4]), Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url")]);
  const auth = randomBytes(16);
  const subscription = { endpoint: `https://fcm.googleapis.com/send/dodo-test-${crypto.randomUUID()}`,
    keys: { p256dh: publicBytes.toString("base64url"), auth: auth.toString("base64url") }, expirationTime: null };
  return { subscription, decrypt(body: string) {
    const bytes = Buffer.from(body, "base64");
    const salt = bytes.subarray(0, 16), length = bytes[20];
    const senderBytes = bytes.subarray(21, 21 + length);
    const sender = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: senderBytes.subarray(1, 33).toString("base64url"), y: senderBytes.subarray(33).toString("base64url") } });
    const secret = diffieHellman({ privateKey, publicKey: sender });
    const ikm = hkdfSync("sha256", secret, auth, Buffer.concat([Buffer.from("WebPush: info\0"), publicBytes, senderBytes]), 32);
    const key = hkdfSync("sha256", Buffer.from(ikm), salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
    const nonce = hkdfSync("sha256", Buffer.from(ikm), salt, Buffer.from("Content-Encoding: nonce\0"), 12);
    const cipher = bytes.subarray(21 + length);
    const decipher = createDecipheriv("aes-128-gcm", Buffer.from(key), Buffer.from(nonce));
    decipher.setAuthTag(cipher.subarray(-16));
    const plain = Buffer.concat([decipher.update(cipher.subarray(0, -16)), decipher.final()]);
    let delimiter = plain.length - 1;
    while (plain[delimiter] === 0) delimiter--;
    if (plain[delimiter] !== 2) throw new Error("Invalid final push record.");
    return JSON.parse(plain.subarray(0, delimiter).toString());
  } };
}

export function verifyVapid(authorization: string, publicKey: string) {
  const match = authorization.match(/^vapid t=([^,]+), k=(.+)$/)!;
  if (!match || match[2] !== publicKey) return false;
  const [header, body, signature] = match[1].split(".");
  const key = Buffer.from(publicKey, "base64url");
  return verify("sha256", Buffer.from(`${header}.${body}`), { dsaEncoding: "ieee-p1363", key: createPublicKey({ format: "jwk", key: {
    kty: "EC", crv: "P-256", x: key.subarray(1, 33).toString("base64url"), y: key.subarray(33).toString("base64url"),
  } }) }, Buffer.from(signature, "base64url"));
}
export type CapturedPush = { endpoint: string; body: string; headers: Record<string, string> };
