"use client"

import { VersionedTransaction, type Connection } from "@solana/web3.js"

export const CLUSTER = process.env.NEXT_PUBLIC_SOLANA_CLUSTER ?? "devnet"
export const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=${CLUSTER}`

/** Where the browser keeps the API key of the user's agent (shown once when the agent is created). */
export const AGENT_KEY = "domino-agent-key"
export const agentKey = () => (typeof window === "undefined" ? null : window.localStorage.getItem(AGENT_KEY))

/** Sign an unsigned v0 transaction (base64, built by the API) with the wallet, send it and wait for confirmation. */
export async function signAndSend(
  connection: Connection,
  signTransaction: <T extends VersionedTransaction>(tx: T) => Promise<T>,
  b64: string,
): Promise<string> {
  const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))
  const signed = await signTransaction(tx)
  const sig = await connection.sendRawTransaction(signed.serialize())
  await connection.confirmTransaction(sig, "confirmed")
  return sig
}
