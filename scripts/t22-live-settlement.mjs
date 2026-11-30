/**
 * t22-live-settlement.mjs — ADR-658 Shape-2 adoption, LIVE settlement legs
 * (task #184, operator "go" 2026-11-02). A REAL on-chain settlement of the
 * fee-bearing instrument through the WIRED x402 path of record:
 *
 *   signNettingFlowFromSeed({seed: custodian, corridor, legs})
 *     → composeNettingFlow resolves the T22FEE registry row
 *     → TransferCheckedWithFee [26,1] with fee = min(ceil(amount×bps/1e4), max_fee)
 *     → custody payer BXCc signs   → sendAndConfirmSolanaTx (devnet)
 *
 * NOT the Shape-2 `proof` legs (those moved the mint BEFORE the composer fee
 * law existed). Here the fee comes ONLY from the registry row — never the
 * caller. Evidence laws: pending JSONL row BEFORE every send (crash-proof),
 * appended the moment a sig confirms; per-leg fresh baselines; delta proof
 * from getTransaction meta + fresh post-readable accounts; ledger close
 * Σdeltas+Δwithheld=0; receipt JSON. Two independent legs (two-run law).
 *
 * Run from /opt/synapticchain/synaptic-fx-terminal: node scripts/t22-live-settlement.mjs
 */
import { solanaRpc, sendAndConfirmSolanaTx, loadKeypair } from "../../mcp/escrow-server/solana-tx.mjs";
import { signNettingFlowFromSeed } from "../../mcp/ptb-controller/ptb-flow.mjs";
import { TOKEN_2022, deriveAssociatedTokenAddress } from "../../mcp/ptb-controller/ata.mjs";
import { resolveAsset } from "../../apps/x402-tswp/src/assets.mjs";
import { validateTswpMemo } from "../../apps/x402-tswp/src/discriminators.mjs";
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";

const RPC = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
if (!/devnet/.test(RPC)) { console.error(JSON.stringify({ error: `rpc_refused: DEVNET-ONLY by law (got ${RPC})` })); process.exit(1); }
const CUSTODIAN = process.env.SOLANA_CUSTODIAN_KEY_FILE || "/root/.synaptic/vault/solana-custodian.json";
const EVIDENCE = "/opt/synapticchain/ops/t22-fee-proof-legs-2026-11-02.jsonl";
const RECEIPT = "/opt/synapticchain/ops/T22-LIVE-SETTLEMENT-RECEIPT-2026-11-02.json";

const T22FEE = resolveAsset("T22FEE"); // registry row — the SOLE fee authority
const MINT = T22FEE.mint;
const RECIPIENT_OWNER = "CjYxcyR9cyaxBD8X8eSLBf6Xk3ABakkHzT7kTGGq6Hdd";
const CORRIDOR = "sol-xrp-corridor";
const AMOUNT = 1_000_000; // 1.0 T22FEE (6 decimals) per leg

const custodian = loadKeypair(CUSTODIAN); // pubkey BXCc… (seed used in-process only)
const custodianAta = deriveAssociatedTokenAddress(custodian.pubkey, TOKEN_2022, MINT);
const recipientAta = deriveAssociatedTokenAddress(RECIPIENT_OWNER, TOKEN_2022, MINT);

const note = (o) => console.log(JSON.stringify(o, null, 2));
function evidence(row) { appendFileSync(EVIDENCE, JSON.stringify(row) + "\n"); }

// SPL-exact expected fee from the registry row (assert the composer agrees).
function expectedFeeFor(amount) {
  const bps = BigInt(T22FEE.fee_bps), maxFee = BigInt(String(T22FEE.max_fee)), amt = BigInt(amount);
  const raw = (amt * bps + 9999n) / 10000n;
  return raw > maxFee ? maxFee : raw;
}

// Token-2022 ACCOUNT: raw amount = u64 LE @64. Mint TLVs from 166 (proven);
// TransferFeeAmount (id=2) carries withheld_amount; TransferFeeConfig (id=1)
// also carries a withheld copy at body off 64 — read both, prefer id=2.
// Token-2022 ACCOUNT law (measured 2026-11-02 on this mint's accounts, space
// 182): 165-byte base + AccountType byte @165 + TLV records from 166 — the
// per-account TransferFeeAmount (id=2) carries that account's withheld fees.
// (Same account_type@165 law as the mint, but accounts carry NO pad.)
function accountWithheld(buf) {
  let withheld = 0n, off = 166;
  while (off + 4 <= buf.length) {
    const id = buf.readUInt16LE(off), len = buf.readUInt16LE(off + 2);
    if (id === 0) break;
    if (id === 2) withheld += buf.readBigUInt64LE(off + 4);
    off += 4 + len;
  }
  return withheld;
}
async function tokenAccount(ata) {
  const j = await solanaRpc("getAccountInfo", [ata, { encoding: "base64" }]);
  if (!j.result?.value) return null;
  const d = Buffer.from(j.result.value.data[0], "base64");
  return { amount: d.readBigUInt64LE(64), withheld: accountWithheld(d) };
}
async function mintTlv() {
  const j = await solanaRpc("getAccountInfo", [MINT, { encoding: "base64" }]);
  const data = Buffer.from(j.result.value.data[0], "base64");
  let out = { withheld_tfa: null, withheld_tfc: null };
  let off = 166;
  while (off + 4 <= data.length) {
    const id = data.readUInt16LE(off), len = data.readUInt16LE(off + 2);
    if (id === 0) break;
    const body = data.subarray(off + 4, off + 4 + len);
    if (id === 2) out.withheld_tfa = body.readBigUInt64LE(0).toString();
    if (id === 1) out.withheld_tfc = body.readBigUInt64LE(64).toString();
    off += 4 + len;
  }
  return out;
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function getTxMeta(sig) {
  // Helus index staleness: a confirmed sig can read null for seconds — bounded
  // retry, never a re-send (the money already moved).
  for (let i = 0; i < 6; i++) {
    const t = (await solanaRpc("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }])).result;
    if (t) return t;
    await sleepMs(5000);
  }
  return null;
}

const FEE = expectedFeeFor(AMOUNT);
note({ phase: "pre-flight", registry: { asset: "T22FEE", mint: MINT, fee_bps: T22FEE.fee_bps, max_fee: String(T22FEE.max_fee) }, payer: custodian.pubkey, recipient_owner: RECIPIENT_OWNER, amount_per_leg: AMOUNT, expected_fee_per_leg: FEE.toString() });

let preWithheld;
{
  const custodianSol = (await solanaRpc("getBalance", [custodian.pubkey])).result.value;
  if (custodianSol < 100_000) throw new Error(`payer_bankrupt: custodian holds ${custodianSol} lamports`);
  preWithheld = await mintTlv();
  note({ phase: "baseline", custodian_sol: custodianSol, mint_withheld_pre: preWithheld });
}

const legs = [];
for (const run of [1, 2]) {
  const uetr = randomUUID();
  const pre = {
    custodian_ata: (await tokenAccount(custodianAta)),
    recipient_ata: (await tokenAccount(recipientAta)),
  };
  if (run === 1) if ((pre.custodian_ata?.amount ?? 0n) < BigInt(AMOUNT)) throw new Error(`custodian_ata_short: ${pre.custodian_ata?.amount} < ${AMOUNT}`);
  if (pre.recipient_ata === null) throw new Error("recipient_ata_missing — compose would need createDestAta, out of scope for this leg");

  // ---- the WIRED path of record: registry-driven fee composition + custody sign
  const signed = await signNettingFlowFromSeed({
    seed: custodian.seed,
    corridor: CORRIDOR,
    legs: [{ asset: "T22FEE", amount: AMOUNT, toOwner: RECIPIENT_OWNER, uetr }],
  });
  const leg = signed.legs[0];
  if (leg.transfer_instruction !== "transfer_checked_with_fee") throw new Error(`composition_not_fee_bearing: ${leg.transfer_instruction}`);
  if (leg.fee_bps !== T22FEE.fee_bps || leg.expected_fee !== FEE.toString()) throw new Error(`fee_mismatch: composer ${leg.expected_fee} vs registry ${FEE}`);
  if (String(leg.amount) !== String(AMOUNT) || leg.mint !== MINT) throw new Error("leg_bind_mismatch");
  if (signed.payer !== custodian.pubkey) throw new Error("payer_mismatch — refusing to send");
  if (!validateTswpMemo(leg.memo).valid) throw new Error("memo_invalid: composed X402 frame failed SSOT validation");

  evidence({ ts: new Date().toISOString(), mint: MINT, what: `live_run${run}:custodian->recipient (wired x402 fee path)`, corridor: CORRIDOR, uetr, amount: AMOUNT, expected_fee: FEE.toString(), memo: leg.memo, blockhash: signed.blockhash, status: "pending" });

  // Pre-send simulate on the exact SIGNED bytes (never send to prove a delta).
  const sim = await solanaRpc("simulateTransaction", [signed.signed_tx, { encoding: "base64", sigVerify: true, replaceRecentBlockhash: false, commitment: "processed" }]);
  if (sim.result?.value?.err) throw new Error(`presend_simulate_failed: ${JSON.stringify(sim.result.value.err)}`);

  const r = await sendAndConfirmSolanaTx(signed.signed_tx, { timeoutMs: 60_000, confirmMs: 90_000 });
  const sig = r.signature;

  // ---- delta proof from live chain state
  const post = { custodian_ata: await tokenAccount(custodianAta), recipient_ata: await tokenAccount(recipientAta) };
  const tx = await getTxMeta(sig);
  if (!tx || tx.meta.err) throw new Error(`tx_meta_not_landed_or_err: sig=${sig}`);
  // Also assert the tx meta's own post token balances agree with the
  // freshly-read accounts (post-reads can go stale for seconds on Helius).
  const metaCust = tx.meta.postTokenBalances.find((b) => b.owner === custodian.pubkey);
  const metaRec = tx.meta.postTokenBalances.find((b) => b.owner === RECIPIENT_OWNER);
  if (metaCust && post.custodian_ata.amount !== BigInt(metaCust.uiTokenAmount.amount)) throw new Error("meta_vs_readback_mismatch (custodian) — reconcile, never fabricate");
  if (metaRec && post.recipient_ata.amount !== BigInt(metaRec.uiTokenAmount.amount)) throw new Error("meta_vs_readback_mismatch (recipient) — reconcile, never fabricate");
  const deltaCust = post.custodian_ata.amount - pre.custodian_ata.amount;
  const deltaRec = post.recipient_ata.amount - pre.recipient_ata.amount;
  const deltaWithheldAcc = post.recipient_ata.withheld - pre.recipient_ata.withheld + (post.custodian_ata.withheld - pre.custodian_ata.withheld);
  const close = BigInt(deltaCust + deltaRec) + deltaWithheldAcc === 0n;
  const asserts = {
    custodian_delta: deltaCust.toString(),           // expect −AMOUNT
    recipient_delta: deltaRec.toString(),            // expect +(AMOUNT − fee)
    withheld_delta_accounts: deltaWithheldAcc.toString(), // expect +fee (dest-side)
    ledger_close_sigma_zero: close,
  };
  const check = deltaCust === -BigInt(AMOUNT) && deltaRec === BigInt(AMOUNT) - FEE && deltaWithheldAcc === FEE && close;
  evidence({
    ts: new Date().toISOString(), mint: MINT, what: `live_run${run}:custodian->recipient (wired x402 fee path) CONFIRMED`,
    corridor: CORRIDOR, uetr, amount: AMOUNT, expected_fee: FEE.toString(), signature: sig, slot: r.slot,
    deltas: asserts, delta_assert: check ? "PASS" : "FAIL — STOP, do not call this leg proven", status: check ? "confirmed" : "confirmed_delta_mismatch",
  });
  note({ phase: `run${run}`, signature: sig, slot: r.slot, uetr, ...asserts, delta_assert: check ? "PASS" : "FAIL" });
  if (!check) throw new Error("delta_mismatch — leg NOT proven; stop");
  legs.push({ run, uetr, signature: sig, slot: r.slot, memo: leg.memo, amount: AMOUNT, expected_fee: FEE.toString(), custodian_delta: deltaCust.toString(), recipient_delta: deltaRec.toString(), withheld_delta: deltaWithheldAcc.toString(), ledger_close: close, blockhash: signed.blockhash });
}

writeFileSync(RECEIPT, JSON.stringify({
  what: "Live T22FEE settlement legs through the WIRED x402 composer path (TransferCheckedWithFee, fee from the registry row)", date: "2026-11-02", corridor: CORRIDOR,
  asset: { asset: "T22FEE", mint: MINT, decimals: T22FEE.decimals, fee_bps: T22FEE.fee_bps, max_fee: String(T22FEE.max_fee), program: TOKEN_2022 },
  payer: custodian.pubkey, recipient_owner: RECIPIENT_OWNER, recipient_ata: recipientAta, custodian_ata: custodianAta,
  legs, evidence_log: EVIDENCE,
}, null, 2));
note({ phase: "done", receipt: RECEIPT, legs: legs.length });