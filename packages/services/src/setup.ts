import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, sendAndConfirmTransaction, SystemProgram, Transaction } from "@solana/web3.js";
import { keypairJson, loadKeypair, connectionFor } from "@domino/solana";
import { SPECIALISTS } from "@domino/agents";

/**
 * One-time setup on Solana devnet (idempotent: existing keys are never replaced, so re-running only
 * fills gaps). The operator (OPERATOR_KEY, default keys/deployer-keypair.json) creates a keypair for
 * each forecasting agent, the resolver and the grader, and sends each a little SOL for message fees.
 * Writes .domino/agent-keys.json and the resolver/grader keys into .env. Keys are written to
 * git-ignored files with mode 600 and never printed.
 */

const ENV = ".env";
const EXAMPLE = ".env.example";
const KEYS_FILE = ".domino/solana-keys.json";

/** SOL sent to each new key (devnet). Topic messages cost about 0.000005 SOL each. */
const FUNDING: Record<string, number> = { agent: 0.05, resolver: 0.1, grader: 0.05 };

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw e;
  }
}

async function writeSecret(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}

/** Set KEY=value in .env only where the key is missing or empty. Creates .env from the example. */
export async function fillEnv(entries: Record<string, string>, path = ENV): Promise<string[]> {
  if (!existsSync(path)) await writeFile(path, existsSync(EXAMPLE) ? await readFile(EXAMPLE, "utf8") : "", { mode: 0o600 });
  const lines = (await readFile(path, "utf8")).split(/\r?\n/);
  const filled: string[] = [];
  for (const [k, v] of Object.entries(entries)) {
    const i = lines.findIndex((l) => l.startsWith(`${k}=`));
    if (i >= 0) {
      if (lines[i]!.slice(k.length + 1).trim() !== "") continue;
      lines[i] = `${k}=${v}`;
    } else {
      lines.push(`${k}=${v}`);
    }
    filled.push(k);
  }
  await writeFile(path, `${lines.join("\n").replace(/\n+$/, "")}\n`, { mode: 0o600 });
  return filled;
}

async function readEnvFile(path = ENV): Promise<Record<string, string>> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const l of (await readFile(path, "utf8")).split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m && m[2]!.trim() !== "") out[m[1]!] = m[2]!.trim();
  }
  return out;
}

export async function setupSolana(log: (m: string) => void = console.log) {
  const env = { ...(await readEnvFile()), ...process.env } as Record<string, string | undefined>;
  const rpc = env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
  if (!/devnet|localhost|127\.0\.0\.1/.test(rpc)) throw new Error("setup only runs against devnet or a local validator");
  const operator = loadKeypair(env.OPERATOR_KEY ?? "keys/deployer-keypair.json");
  const conn = connectionFor(rpc);
  log(`operator ${operator.publicKey.toBase58()}: ${((await conn.getBalance(operator.publicKey)) / LAMPORTS_PER_SOL).toFixed(3)} SOL`);

  const keys = await readJson<Record<string, string>>(KEYS_FILE, {});
  const keyOf = async (name: string, sol: number): Promise<Keypair> => {
    if (keys[name]) return loadKeypair(keys[name]!);
    const k = Keypair.generate();
    keys[name] = keypairJson(k);
    await writeSecret(KEYS_FILE, keys);
    await fund(k.publicKey, sol);
    log(`created ${name}: ${k.publicKey.toBase58()} (${sol} SOL)`);
    return k;
  };
  const fund = async (to: PublicKey, sol: number) => {
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: operator.publicKey, toPubkey: to, lamports: Math.round(sol * LAMPORTS_PER_SOL) }));
    await sendAndConfirmTransaction(conn, tx, [operator]);
  };

  const agents: Record<string, Keypair> = {};
  for (const p of SPECIALISTS) agents[p.id] = await keyOf(p.id, FUNDING.agent!);
  const resolver = await keyOf("resolver", FUNDING.resolver!);
  const grader = await keyOf("grader", FUNDING.grader!);

  // .domino/agent-keys.json: each forecasting agent signs its own messages and is paid to its own address.
  const keysPath = env.DOMINO_AGENT_KEYS ?? ".domino/agent-keys.json";
  const agentKeys = await readJson<Record<string, { accountId: string; privateKey: string; payee: string; name?: string }>>(keysPath, {});
  for (const p of SPECIALISTS) {
    if (agentKeys[p.id]) continue;
    const k = agents[p.id]!;
    agentKeys[p.id] = { accountId: k.publicKey.toBase58(), privateKey: keypairJson(k), payee: k.publicKey.toBase58(), name: p.name };
  }
  await writeSecret(keysPath, agentKeys);
  log(`wrote ${keysPath}`);

  const filled = await fillEnv({ RESOLVER_KEY: keypairJson(resolver), GRADER_KEY: keypairJson(grader) });
  log(`.env: set ${filled.length ? filled.join(", ") : "nothing (already set)"}`);
  log("\nNext: domino registry:create, put the topic in DOMINO_REGISTRY_TOPIC, then domino agents:register.");
  return { agents: Object.keys(agents), resolver: resolver.publicKey.toBase58(), grader: grader.publicKey.toBase58() };
}
