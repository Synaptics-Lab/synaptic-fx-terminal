/**
 * probe-token2022-memo-gate.mts — Shape-2 gate probe (ADR-658 Shape 2):
 * does the estate's Token-2022 OUSD-class DEVNET mint enforce a memo gate on
 * transfers, and what does the T-22 transfer recipe look like under
 * simulateTransaction?
 *
 * READ-ONLY, ZERO MONEY MOVED, ZERO KEYS HELD ON THE WIRE:
 *  1. getAccountInfo on the estate OUSD mint + the custodian ATA — census the
 *     Token-2022 extension TLVs (memo-transfer gate lives on the TOKEN
 *     ACCOUNT, transfer-fee lives on the MINT);
 *  2. build a Token-2022 TransferChecked (ix tag 12) over the vendored PTB
 *     stack — once WITHOUT a memo, once WITH the proven zero-account SPL memo
 *     v2 — and simulateTransaction BOTH (sigVerify:false,
 *     replaceRecentBlockhash:true);
 *  3. assert the two simulated accounts' balances are untouched on-chain
 *     before/after (nothing was ever sent), then emit the verdict.
 *
 * Gate verdict semantics: gate = the memo-less sim fails AND the memo sim
 * passes. no-gate = both pass (current estate mint expectation — plain
 * InitializeMint2, no extensions). Either way the simulateTransaction recipe
 * itself is the reusable proof machinery for the fee-bearing mint's later
 * delta proofs (never send to prove a delta — simulate first, send once).
 *
 * Run from /opt/synapticchain/synaptic-fx-terminal: npx tsx scripts/probe-token2022-memo-gate.mts
 */
import { solanaBlockhash, b58encode, b58decode, solanaRpc } from "../../mcp/escrow-server/solana-tx.mjs";
import { unsignedPtbTx } from "../../mcp/ptb-controller/solana-ptb.mjs";
import { TOKEN_2022, deriveAssociatedTokenAddress } from "../../mcp/ptb-controller/ata.mjs";
import { loadKeypair } from "../../mcp/escrow-server/solana-tx.mjs";
import { readFileSync } from "node:fs";

const RPC = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
if (!/devnet/.test(RPC)) {
  console.error(JSON.stringify({ error: `rpc_refused: probe is DEVNET-ONLY by law (got ${RPC})` }));
  process.exit(1);
}
const OUSD_MINT = process.env.EXCHANGE_OUSD_MINT;
if (!OUSD_MINT) {
  console.error(JSON.stringify({ error: "EXCHANGE_OUSD_MINT required (e.g. 2ANrmtAcMd8eihFGvbyAkrAWveq8nU6uMTigbWBuigNe)" }));
  process.exit(1);
}
const CUSTODIAN = process.env.SOLANA_CUSTODIAN_KEY_FILE || "/root/.synaptic/vault/solana-custodian.json";
const MEMO_V2 = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

// solanaRpc returns the FULL JSON-RPC body — unwrap .result once here so the
// probe body reads the data directly, and refuse a 429-at-last-endpoint loudly.
async function rpc(method: string, params: unknown[]) {
  const body: any = await solanaRpc(method, params);
  if (!body || body.error) throw new Error(`rpc_${method}: ${JSON.stringify(body?.error ?? body).slice(0, 200)}`);
  return body.result;
}

// Token-2022 extension TLV ids (SPL spec) — census labels, never authority.
const T22_EXT: Record<number, string> = {
  0: "TransferFeeConfig", 1: "TransferFeeAmount", 2: "InterestBearingConfig",
  5: "CpiGuard", 6: "DefaultAccountState", 8: "ImmutableOwner",
  9: "TransferHook", 10: "TransferHookAccount", 12: "MemoTransfer",
  14: "MetadataPointer", 17: "GroupPointer", 18: "GroupMemberPointer",
};

function tlvCensus(data: Buffer, baseLen: number): { id: number; name: string; len: number; requireMemos?: boolean }[] {
  const out: { id: number; name: string; len: number; requireMemos?: boolean }[] = [];
  if (data.length <= baseLen) return out;
  let off = baseLen;
  while (off + 4 <= data.length) {
    const id = data.readUInt16LE(off);
    const len = data.readUInt16LE(off + 2);
    const body = data.subarray(off + 4, off + 4 + len);
    const rec: { id: number; name: string; len: number; requireMemos?: boolean } = { id, name: T22_EXT[id] ?? `unknown_${id}`, len: len + 4 };
    if (id === 12 && body.length >= 1) rec.requireMemos = body[0] === 1;
    out.push(rec);
    off += 4 + len;
  }
  return out;
}

function simError(sim: { value: any }): string | null {
  const meta = sim?.value?.err ?? sim?.value;
  if (sim?.value?.err === null) return null;
  return JSON.stringify(sim?.value?.err ?? sim, null, 1).slice(0, 400);
}

async function main() {
  const custodian = loadKeypair(CUSTODIAN); // pubkey only ever used/surfaced
  const owner = custodian.pubkey;
  const ata = deriveAssociatedTokenAddress(owner, TOKEN_2022, OUSD_MINT);

  // 1. census
  const mintAcc = await rpc("getAccountInfo", [OUSD_MINT, { encoding: "base64" }]);
  const ataAcc = await rpc("getAccountInfo", [ata, { encoding: "base64" }]);
  if (mintAcc.value === null) { console.error(JSON.stringify({ error: `mint_not_found:${OUSD_MINT}` })); process.exit(1); }
  const mintData = Buffer.from(mintAcc.value.data[0], "base64");
  const decimals = mintData[44];
  const mintOwner = mintAcc.value.owner;
  const ataData = ataAcc.value ? Buffer.from(ataAcc.value.data[0], "base64") : Buffer.alloc(0);
  const ataBal = ataAcc.value
    ? (await rpc("getTokenAccountBalance", [ata])).value.uiAmount
    : null;

  const preAta = ataAcc.value ? Number((await rpc("getTokenAccountBalance", [ata])).value.uiAmount) : null;
  const preOwner = Number((await rpc("getBalance", [owner])).value) / 1e9;

  // 2. two simulate-only recipes over the vendored PTB stack
  const blockhash = await solanaBlockhash();
  const transferChecked = {
    programId: TOKEN_2022,
    keys: [
      { pubkey: ata, isSigner: false, isWritable: true },   // source
      { pubkey: OUSD_MINT, isSigner: false, isWritable: true }, // mint
      { pubkey: ata, isSigner: false, isWritable: true },   // destination (self-transfer: never moves anything even if a sim bug slipped into a send)
      { pubkey: owner, isSigner: true, isWritable: false }, // owner
    ],
    data: Buffer.concat([Buffer.from([12]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(1n); return b; })(), Buffer.from([decimals])]),
  };
  const memoV2 = { programId: MEMO_V2, keys: [], data: Buffer.from("X402:PROBE-MEMO-GATE", "utf8") };

  // simulateTransaction sanitizes the wire even with sigVerify:false: the
  // message header requires 1 signature, so the wire needs a slot — a
  // placeholder 64-zero-byte sig, never a key. The message body from the
  // vendored unsigned builder is otherwise unchanged.
  const wireForSim = (b64: string) => {
    const buf = Buffer.from(b64, "base64");
    return Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 0), buf.subarray(1)]).toString("base64");
  };
  const noMemo = wireForSim(unsignedPtbTx({ payerPubkey: owner, blockhash, instructions: [transferChecked] }));
  const withMemo = wireForSim(unsignedPtbTx({ payerPubkey: owner, blockhash, instructions: [memoV2, transferChecked] }));

  const simNoMemo = await rpc("simulateTransaction", [noMemo, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true }]);
  const simWithMemo = await rpc("simulateTransaction", [withMemo, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true }]);

  // 3. zero-money assertion (nothing was ever sent; read the live balances again)
  const postAta = ataAcc.value ? Number((await rpc("getTokenAccountBalance", [ata])).value.uiAmount) : null;
  const postOwner = Number((await rpc("getBalance", [owner])).value) / 1e9;

  const errNoMemo = simError(simNoMemo as any);
  const errWithMemo = simError(simWithMemo as any);
  const gate = errNoMemo === null && errWithMemo === null ? "no_gate"
    : errNoMemo !== null && errWithMemo === null ? "gate_enforced"
    : errNoMemo !== null && errWithMemo !== null ? "blocked_both"
    : "indeterminate";

  const verdict = {
    probe: "probe-token2022-memo-gate",
    law: "read-only, zero money moved, zero keys on the wire",
    rpc: "solana DEVNET",
    mint: OUSD_MINT, decimals, mint_owner_program: mintOwner,
    ata, ata_owner: owner, ata_balance: ataBal,
    ata_extensions: ataAcc.value ? tlvCensus(ataData, 165) : [],
    mint_extensions: tlvCensus(mintData, 82),
    sim_transfer_without_memo: errNoMemo === null ? "simulate_pass" : `simulate_fail ${simError(simNoMemo as any)}`,
    sim_transfer_with_memo_v2: errWithMemo === null ? "simulate_pass" : `simulate_fail ${simError(simWithMemo as any)}`,
    gate_verdict: gate,
    money_moved: { token_delta: preAta === postAta ? 0 : `MOVED ${preAta}->${postAta}`, sol_delta: preOwner === postOwner ? 0 : `MOVED ${preOwner}->${postOwner}` },
    next: gate === "no_gate"
      ? "estate mint carries no memo gate — the fee-bearing Shape-2 asset is created as a NEW T-22 mint (InitializedTransferFeeConfig [+ MemoTransfer requireMemos]) via the ousd-estate-mint.mjs vendored path; fee math proven by the same simulateTransaction recipe before any real transfer"
      : gate === "gate_enforced"
      ? "gate proven live on this asset — wire the memo law into the corridor's solana lane"
      : "inspect sim errors above before any further step",
  };
  console.log(JSON.stringify(verdict, null, 2));
}

main().catch((e) => {
  console.error(JSON.stringify({ error: `probe_failed: ${String(e && e.message || e).slice(0, 300)}` }));
  process.exit(1);
});