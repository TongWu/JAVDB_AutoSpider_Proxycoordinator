/** ADR-065 — shared AES-GCM helper used by GlobalLoginState and the proxy roster. */
import { describe, expect, it } from "vitest";
import { decryptString, deriveAesKey, encryptString } from "../src/secret_box";

describe("secret_box", () => {
  it("decrypts a cookie written before the refactor", async () => {
    const key = await deriveAesKey("test-token", "global-login-state-v1", "aes-gcm-key");
    expect(
      await decryptString(key, "AAECAwQFBgcICQoLHR3EwJGDRT5WL6igToxYM9rJxLR41lpl8eCAorY"),
    ).toBe("cookie-vector");
  });

  it("round-trips and uses a fresh IV", async () => {
    const key = await deriveAesKey("k", "s", "i");
    const a = await encryptString(key, "x");
    expect(await encryptString(key, "x")).not.toBe(a);
    expect(await decryptString(key, a)).toBe("x");
  });

  it("rejects the wrong key", async () => {
    const ct = await encryptString(await deriveAesKey("k1", "s", "i"), "x");
    await expect(decryptString(await deriveAesKey("k2", "s", "i"), ct)).rejects.toThrow();
  });
});
