/** What the signer keeps on the user's disk: the wallet, the policy the user sets, and the journal of what it signed. */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { NETWORKS, type NetworkId } from "./chain.ts";
import { decodeAddress } from "./hash.ts";
import { isPhrase, type Keypair, keypairFromPhrase, newPhrase } from "./keys.ts";
import { VERSION } from "./version.ts";

/** A refusal the user can act on: the tool answers with its message as an error. */
export class Refused extends Error {
  override readonly name = "Refused";
}

/** The signer's folder. A relative one would follow the folder each client starts the server in, and so name several wallets. */
export function signerHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.TAOSWAP_SIGNER_HOME?.trim() || join(homedir(), ".config", "taoswap-signer");
  if (!isAbsolute(home)) throw new Refused(`TAOSWAP_SIGNER_HOME must be an absolute path: got ${home}`);
  return home;
}

const walletFile = (home: string) => join(home, "wallet.json");
export const policyFile = (home: string, network: NetworkId) => join(home, `policy-${network}.json`);
const journalFile = (home: string, network: NetworkId) => join(home, `journal-${network}.jsonl`);

interface Sealed {
  kdf: "scrypt";
  n: number;
  r: number;
  p: number;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface WalletFile {
  version: 1;
  address: string;
  created_at: string;
  /** The recovery phrase in clear, on a wallet created without a password. */
  phrase?: string;
  /** The recovery phrase under TAOSWAP_SIGNER_PASSWORD. */
  sealed?: Sealed;
}

const SCRYPT = { n: 2 ** 15, r: 8, p: 1 };

function seal(phrase: string, password: string): Sealed {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(password, salt, 32, { N: SCRYPT.n, r: SCRYPT.r, p: SCRYPT.p, maxmem: 128 * SCRYPT.n * SCRYPT.r * 2 });
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(phrase, "utf8"), cipher.final()]);
  return {
    kdf: "scrypt",
    ...SCRYPT,
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    ciphertext: ciphertext.toString("hex"),
  };
}

function unseal(sealed: Sealed, password: string): string {
  if (sealed.kdf !== "scrypt" || ![sealed.n, sealed.r, sealed.p].every(Number.isInteger) || sealed.n > 2 ** 20)
    throw new Refused("The wallet file is sealed in a way this version does not read.");
  const key = scryptSync(password, Buffer.from(sealed.salt, "hex"), 32, {
    N: sealed.n,
    r: sealed.r,
    p: sealed.p,
    maxmem: 128 * sealed.n * sealed.r * 2,
  });
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "hex"));
  decipher.setAuthTag(Buffer.from(sealed.tag, "hex"));
  try {
    return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "hex")), decipher.final()]).toString("utf8");
  } catch {
    throw new Refused("TAOSWAP_SIGNER_PASSWORD does not open the wallet file.");
  }
}

/** The caps and the daily count are read from these files: one that another account of the machine owns or can write is refused. */
function ownedAlone(path: string): void {
  if (process.platform === "win32") return;
  const { mode, uid } = statSync(path);
  const own = process.getuid?.();
  if (uid !== own && uid !== 0)
    throw new Refused(
      `${path} belongs to another account of this machine, user ${uid}, and this server runs as user ${own}: run chown ${own} on it, or start the server as its owner.`,
    );
  if ((mode & 0o022) !== 0) throw new Refused(`${path} can be written by other accounts of this machine: run chmod go-w on it.`);
}

function ensureHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  ownedAlone(home);
}

function readWallet(home: string): WalletFile | undefined {
  const path = walletFile(home);
  if (!existsSync(path)) return undefined;
  // Like an SSH key, a wallet file other accounts of the machine can read is refused rather than used.
  if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0)
    throw new Refused(`${path} is readable by other accounts of this machine: run chmod 600 on it.`);
  let file: WalletFile;
  try {
    file = JSON.parse(readFileSync(path, "utf8")) as WalletFile;
  } catch {
    // The parser's own message quotes the text around the fault, which can be words of the phrase.
    throw new Refused(`${path} is not valid JSON, and its content is not shown: restore the wallet from its recovery phrase.`);
  }
  if (file?.version !== 1 || typeof file.address !== "string") throw new Refused(`${path} is not a taoswap-signer wallet file.`);
  return file;
}

/** The wallet's address, read without opening its phrase; undefined when no wallet exists yet. */
export function walletAddress(home: string): string | undefined {
  return readWallet(home)?.address;
}

/** Whether a password seals the wallet file. One set after the wallet was created seals nothing. */
export function walletSealed(home: string): boolean {
  return readWallet(home)?.sealed !== undefined;
}

/**
 * Creates the wallet: a new phrase written to a file only this account reads, sealed when a password is given. An existing wallet
 * is never replaced, and the phrase is returned to no caller.
 */
export function createWallet(home: string, password: string | undefined, now: Date = new Date()): { address: string; path: string } {
  ensureHome(home);
  const path = walletFile(home);
  const phrase = newPhrase();
  const { address } = keypairFromPhrase(phrase);
  const file: WalletFile = {
    version: 1,
    address,
    created_at: now.toISOString(),
    ...(password ? { sealed: seal(phrase, password) } : { phrase }),
  };
  try {
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: "wx", flush: true });
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code === "EEXIST") throw new Refused(`A wallet already exists at ${path}: it is never replaced.`);
    throw caught;
  }
  chmodSync(path, 0o600);
  return { address, path };
}

function openPhrase(home: string, password: string | undefined): string {
  const file = readWallet(home);
  if (!file) throw new Refused("No wallet yet: call create_wallet first.");
  let phrase = file.phrase;
  if (file.sealed) {
    if (!password) throw new Refused("The wallet file is sealed: set TAOSWAP_SIGNER_PASSWORD in the server's environment.");
    phrase = unseal(file.sealed, password);
  }
  if (typeof phrase !== "string" || !isPhrase(phrase)) throw new Refused(`${walletFile(home)} holds no valid recovery phrase.`);
  if (keypairFromPhrase(phrase).address !== file.address)
    throw new Refused(`${walletFile(home)} names another address than its phrase gives.`);
  return phrase;
}

/** The wallet's key, to sign with. */
export function openWallet(home: string, password: string | undefined): Keypair {
  return keypairFromPhrase(openPhrase(home, password));
}

/** The recovery phrase, for the `backup` command alone: no tool calls this. */
export function recoveryPhrase(home: string, password: string | undefined): string {
  return openPhrase(home, password);
}

/** The limits the user sets, in a file no tool writes. */
export interface Policy {
  /** The most TAO one trade may be worth. */
  max_tao_per_trade: number;
  /** The most TAO the trades of any 24 hours may be worth together. */
  max_tao_per_day: number;
  /** The widest price tolerance a trade may ask for, in percent, its own price impact included. */
  max_tolerance_percent: number;
  /** The subnets that may be traded, root being 0; null for all. */
  netuids: number[] | null;
  /** The validators a stake may go to, the first being the default. */
  validators: string[];
  /** The coldkey traded for through a Staking proxy it granted to this wallet; null to trade the wallet's own funds. */
  acts_for: string | null;
}

export function defaultPolicy(network: NetworkId): Policy {
  return {
    max_tao_per_trade: 1,
    max_tao_per_day: 5,
    max_tolerance_percent: 1,
    netuids: null,
    validators: [NETWORKS[network].validator],
    acts_for: null,
  };
}

const POLICY_KEYS = ["max_tao_per_trade", "max_tao_per_day", "max_tolerance_percent", "netuids", "validators", "acts_for"] as const;

function checkPolicy(value: unknown, path: string): Policy {
  const wrong = (what: string): never => {
    throw new Refused(`${path}: ${what}. Nothing is signed until the file is fixed.`);
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return wrong("the policy is not a JSON object");
  const policy = value as Record<string, unknown>;
  const unknown = Object.keys(policy).filter((key) => !(POLICY_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) return wrong(`unknown setting ${unknown.join(", ")}`);
  const missing = POLICY_KEYS.filter((key) => !(key in policy));
  if (missing.length > 0) return wrong(`missing setting ${missing.join(", ")}`);
  const amount = (key: "max_tao_per_trade" | "max_tao_per_day") => {
    const n = policy[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 21_000_000) wrong(`${key} must be an amount of TAO, 0 or more`);
  };
  amount("max_tao_per_trade");
  amount("max_tao_per_day");
  const tolerance = policy.max_tolerance_percent;
  if (typeof tolerance !== "number" || !(tolerance >= 0.01 && tolerance <= 50)) wrong("max_tolerance_percent must be from 0.01 to 50");
  const netuids = policy.netuids;
  if (netuids !== null && !(Array.isArray(netuids) && netuids.every((n) => Number.isInteger(n) && n >= 0 && n <= 65535)))
    wrong("netuids must be null or a list of netuids from 0 to 65535");
  const address = (candidate: unknown, key: string) => {
    if (typeof candidate !== "string") return wrong(`${key}: not an address`);
    try {
      decodeAddress(candidate);
    } catch (caught) {
      wrong(`${key}: ${caught instanceof Error ? caught.message : "not an address"}`);
    }
  };
  if (!Array.isArray(policy.validators)) return wrong("validators must be a list of hotkey addresses");
  for (const hotkey of policy.validators) address(hotkey, "validators");
  if (policy.acts_for !== null) address(policy.acts_for, "acts_for");
  return policy as unknown as Policy;
}

/** The command that writes a missing policy file, for the user to run. */
export const policyCommand = (network: NetworkId) =>
  `npx -y taoswap-signer@${VERSION} policy${network === "finney" ? "" : ` --network ${network}`}`;

/** Writes the policy file with the defaults where none exists, and says whether it did: an existing file is never replaced. */
export function writeDefaultPolicy(home: string, network: NetworkId): boolean {
  ensureHome(home);
  try {
    writeFileSync(policyFile(home, network), `${JSON.stringify(defaultPolicy(network), null, 2)}\n`, { mode: 0o600, flag: "wx" });
    return true;
  } catch (caught) {
    if ((caught as NodeJS.ErrnoException).code !== "EEXIST") throw caught;
    return false;
  }
}

/**
 * The policy as the file states it now. A file that is missing or does not read whole refuses every trade: the defaults are written
 * with the wallet and by the `policy` command, never at a trade, so deleting the file stops the signer.
 */
export function loadPolicy(home: string, network: NetworkId): Policy {
  ensureHome(home);
  const path = policyFile(home, network);
  if (!existsSync(path))
    throw new Refused(
      `${path} is missing, and nothing is signed without it. The user writes it again with the default limits by running ${policyCommand(network)} in their own terminal, then sets their limits.`,
    );
  ownedAlone(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Refused(`${path} is not valid JSON. Nothing is signed until the file is fixed.`);
  }
  return checkPolicy(parsed, path);
}

export type TradeStatus = "submitted" | "included" | "failed" | "refused" | "expired";

/** One trade the signer signed, as the journal keeps it: a later line with the same hash replaces an earlier one. */
export interface JournalEntry {
  time: string;
  hash: string;
  status: TradeStatus;
  kind: "stake" | "unstake" | "swap";
  sell: "tao" | number;
  buy: "tao" | number;
  /** The amount sold, in rao of the sold asset. */
  amount: string;
  /** What the trade is worth in TAO, in rao: what the caps count. */
  tao_value: string;
  /** The coldkey traded for. */
  account: string;
  method: string;
  /** The block the transaction's lifetime started at, and its bytes, to find it again. */
  birth: number;
  transaction: string;
  block?: number;
  index?: number;
  error?: string;
  /** TAO and alpha that moved, in rao, once included. */
  moved?: { name: string; netuid: number; tao: string; alpha: string }[];
}

/** Adds a line and has the disk keep it: a trade sent and then lost from the journal would no longer count against the caps. */
export function appendJournal(home: string, network: NetworkId, entry: JournalEntry): void {
  ensureHome(home);
  const file = openSync(journalFile(home, network), "a", 0o600);
  try {
    writeSync(file, `${JSON.stringify(entry)}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

const STATUSES: readonly string[] = ["submitted", "included", "failed", "refused", "expired"] satisfies TradeStatus[];
const digits = (value: unknown) => typeof value === "string" && /^\d+$/.test(value);

/** Whether a journal line holds what the caps and the settling of a trade read from it. */
function isEntry(value: unknown): value is JournalEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.hash === "string" &&
    typeof entry.status === "string" &&
    STATUSES.includes(entry.status) &&
    typeof entry.time === "string" &&
    Number.isFinite(Date.parse(entry.time)) &&
    digits(entry.amount) &&
    digits(entry.tao_value) &&
    typeof entry.transaction === "string" &&
    Number.isSafeInteger(entry.birth)
  );
}

/** The journal's trades, oldest first, each in its latest state. */
export function readJournal(home: string, network: NetworkId): JournalEntry[] {
  const path = journalFile(home, network);
  if (!existsSync(path)) return [];
  ownedAlone(home);
  ownedAlone(path);
  const unread = new Refused(
    `${path} holds a line that is not a trade. Nothing is signed until the file is fixed, since the daily cap reads it.`,
  );
  const latest = new Map<string, JournalEntry>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      throw unread;
    }
    if (!isEntry(entry)) throw unread;
    latest.set(entry.hash, entry);
  }
  return [...latest.values()];
}

/**
 * What the trades sent in the 24 hours before `now` are worth together, in rao, whatever became of them: that one was refused,
 * failed or expired is the node's word alone, and the cap holds against a node that lies.
 */
export function spentLastDay(entries: readonly JournalEntry[], now: Date): bigint {
  const since = now.getTime() - 24 * 3600 * 1000;
  return entries.filter((entry) => Date.parse(entry.time) >= since).reduce((total, entry) => total + BigInt(entry.tao_value), 0n);
}
