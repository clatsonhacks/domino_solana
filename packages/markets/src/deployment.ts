import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { MarketsClient } from "./client.js";
import { PROGRAM_ID } from "./program.js";

const here = dirname(fileURLToPath(import.meta.url));
export const DEPLOYMENT_FILE = resolve(here, "../../../deployments/solana.devnet.json");

export interface MarketsDeployment {
  cluster: "devnet" | "mainnet-beta" | "localnet";
  rpcUrl: string;
  programId: string;
  /** USDC test token (6 decimals) the markets pay in. */
  mint: string;
  mintAuthority: string;
  resolver: string;
  feeRecipient: string;
  deployedAt: string;
}

export const DEFAULT_RPC = "https://api.devnet.solana.com";

/** The deployment, from env (DOMINO_MINT / SOLANA_RPC_URL) or the committed deployment file. */
export async function loadDeployment(env: NodeJS.ProcessEnv = process.env): Promise<MarketsDeployment> {
  let file: Partial<MarketsDeployment> = {};
  try {
    file = JSON.parse(await readFile(DEPLOYMENT_FILE, "utf8")) as MarketsDeployment;
  } catch {
    // no file yet
  }
  const mint = env.DOMINO_MINT ?? file.mint;
  if (!mint) throw new Error(`no market deployment: set DOMINO_MINT or run \`domino-markets setup\` (writes ${DEPLOYMENT_FILE})`);
  return {
    cluster: file.cluster ?? "devnet",
    rpcUrl: env.SOLANA_RPC_URL ?? file.rpcUrl ?? DEFAULT_RPC,
    programId: file.programId ?? PROGRAM_ID.toBase58(),
    mint,
    mintAuthority: file.mintAuthority ?? "",
    resolver: file.resolver ?? "",
    feeRecipient: file.feeRecipient ?? "",
    deployedAt: file.deployedAt ?? new Date(0).toISOString(),
  };
}

/** One-time setup: the program config (resolver, fee recipient) and the USDC test token. */
export async function setupDeployment(admin: Keypair, opts: { rpcUrl?: string; resolver?: PublicKey } = {}): Promise<MarketsDeployment> {
  const rpcUrl = opts.rpcUrl ?? DEFAULT_RPC;
  const resolver = opts.resolver ?? admin.publicKey;
  let existing: MarketsDeployment | undefined;
  try {
    existing = JSON.parse(await readFile(DEPLOYMENT_FILE, "utf8")) as MarketsDeployment;
  } catch {
    // first run
  }
  const bare = new MarketsClient({ rpcUrl, mint: PublicKey.default, signer: admin });
  const mint = existing?.mint ? new PublicKey(existing.mint) : await bare.createMint();
  const client = new MarketsClient({ rpcUrl, mint, signer: admin });
  await client.initConfig(resolver, admin.publicKey);
  const cfg = await client.config();
  const out: MarketsDeployment = {
    cluster: "devnet",
    rpcUrl,
    programId: PROGRAM_ID.toBase58(),
    mint: mint.toBase58(),
    mintAuthority: admin.publicKey.toBase58(),
    resolver: cfg?.resolver.toBase58() ?? resolver.toBase58(),
    feeRecipient: cfg?.feeRecipient.toBase58() ?? admin.publicKey.toBase58(),
    deployedAt: existing?.deployedAt ?? new Date().toISOString(),
  };
  await mkdir(dirname(DEPLOYMENT_FILE), { recursive: true });
  await writeFile(DEPLOYMENT_FILE, `${JSON.stringify(out, null, 2)}\n`);
  return out;
}
