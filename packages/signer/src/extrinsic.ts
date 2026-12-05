/** A signed transaction, in the chain's version 4 format. */
import { blake2b256 } from "./hash.ts";
import type { Keypair } from "./keys.ts";
import type { Extension } from "./metadata.ts";
import { ACCOUNT_ADDRESS, extensionBytes, type SigningContext, SR25519_SIGNATURE } from "./pins.ts";
import { compact, concat, toHex, u8 } from "./scale.ts";

const SIGNED_V4 = 0x84;

export interface SignedTransaction {
  bytes: Uint8Array;
  /** The hash explorers and the node know it by. */
  hash: string;
}

/** Signs `call` for `signer`: the signature covers the call, the nonce, the era, and the chain's genesis and runtime versions. */
export function signTransaction(
  extensions: readonly Extension[],
  call: Uint8Array,
  signer: Keypair,
  context: SigningContext,
): SignedTransaction {
  const { extra, implicit } = extensionBytes(extensions, context);
  const payload = concat(call, extra, implicit);
  // The chain signs the hash of a payload longer than 256 bytes.
  const signature = signer.sign(payload.length > 256 ? blake2b256(payload) : payload);
  const body = concat(u8(SIGNED_V4), u8(ACCOUNT_ADDRESS), signer.publicKey, u8(SR25519_SIGNATURE), signature, extra, call);
  const bytes = concat(compact(body.length), body);
  return { bytes, hash: toHex(blake2b256(bytes)) };
}
