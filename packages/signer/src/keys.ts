/** The wallet's key: a recovery phrase, and the sr25519 pair every Bittensor wallet derives from it. */
import { pbkdf2Sync } from "node:crypto";
import { generateMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { getPublicKey, secretFromSeed, sign, verify } from "@scure/sr25519";
import { encodeAddress } from "./hash.ts";

export interface Keypair {
  address: string;
  publicKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array;
}

/** A new 12-word phrase, from the system's random source. */
export function newPhrase(): string {
  return generateMnemonic(wordlist, 128);
}

export function isPhrase(phrase: string): boolean {
  return validateMnemonic(phrase, wordlist);
}

/**
 * The pair polkadot.js, btcli and taoswap.org derive from the same phrase, so the user can restore the wallet in any of them:
 * the phrase's entropy stretched by PBKDF2 into a 32-byte seed (Substrate's way, not BIP-39's), then sr25519.
 */
export function keypairFromPhrase(phrase: string): Keypair {
  const entropy = mnemonicToEntropy(phrase, wordlist);
  const seed = pbkdf2Sync(entropy, "mnemonic", 2048, 64, "sha512").subarray(0, 32);
  const secretKey = secretFromSeed(Uint8Array.from(seed));
  const publicKey = getPublicKey(secretKey);
  return {
    address: encodeAddress(publicKey),
    publicKey,
    sign(message) {
      const signature = sign(secretKey, message);
      if (!verify(message, signature, publicKey)) throw new Error("the signature does not verify against the wallet's own key");
      return signature;
    },
  };
}
