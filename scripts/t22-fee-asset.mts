/**
 * t22-fee-asset.mts — Shape-2 fee-bearing Token-2022 mint of record (ADR-658
 * Shape 2, task #178). A NEW devnet mint with a TransferFeeConfig applied at
 * the protocol level: every TransferChecked on it provably withhold-exact bps
 * — protocol truth, not corridor convention.
 *
 * Laws honored: DEVNET-ONLY; web3.js banned (vendored PTB stack only —
 * mcp/escrow-server/solana-tx.mjs + mcp/ptb-controller/{solana-ptb,ata}.mjs);
 * NOKEYS (keys by PATH, raw 64-byte [seed][pub] files, chmod 600, only
 * pubkeys ever surfacing); simulate BEFORE every send (never send to prove a
 * delta); nothing in ousd-estate-mint.mjs is edited — this is a sibling.
 *
 * Wire truths baked in (all from live-proven ousd-estate-mint.mjs):
 *  - System::CreateAccount data = 4B u32 LE tag 0 + 8B lamports + 8B space +
 *    32B owner = 52 bytes (NOT u8 tags);
 *  - InitializeMint2 tag 20 = [20, decimals] + authority + someFlag + freeeze
 *    authority = 67 bytes;
 *  - extensions initialized BEFORE InitializeMint2; mint account layout
 *    (PROVEN live 2026-11-02): 82 base + 83 zero pad + account_type@165
 *    (=1 Mint) + TLV records from 166. TransferFeeConfig TLV record =
 *    2B type(1) + 2B len(108) + 108B body → mint space = 278 EXACTLY
 *    (a 168/169-byte account gets InvalidAccountData from init_extension);
 *  - deployed devnet TransferFeeConfig body layout (parsed from the real
 *    landed mint): fee_config_authority[0..32] MaybeNull, withdraw_withheld
 *    [32..64], withheld_amount[64..72], then TWO TransferFees of 18B each —
 *    per fee: epoch(8) + MAXIMUM_FEE(8) + BASIS_POINTS(2) [deployed order —
 *    values decoded 6/6 exact: epoch 1198, max 1e12, bps 50 ×2];
 *  - InitializeTransferFeeConfig tag 26 data = [26,0] + COption packed on
 *    the INSTRUCTION wire (None = 1 byte 0x00, Some = 0x01 + 32B key) ×2 +
 *    u16 bps LE + u64 max_fee LE, account [mint];
 *  - MintTo tag 7: accts [mint w, dest w, authority]; TransferChecked tag 12:
 *    accts [source w, mint w, dest w, owner s], data [12][u8 amt LE][9 dec];
 *  - SPL memo v2 zero-account carrier is the proven on-wire memo.
 *
 * Commands:
 *   keygen  <file>            → new raw-64 keypair file (fails if exists)
 *   mint    <mintKeyFile>     → simulate-then-send CreateAccount +
 *                               InitializeTransferFeeConfig + InitializeMint2;
 *                               verifies the TLV readback (bps from the
 *                               mint's OWN config, never from env)
 *   fund    <mint> <ownerPub> <minorAmt> → CreateIdempotent ATA + MintTo
 *   proof <mint> <recipientPub> → the fee proof: leg-1 custodian→recipient
 *                               100_000_000 minor, assert dest delta =
 *                               amount − fee; leg-2 recipient→custodian
 *                               (recipient signs), assert mirror. Receipt to
 *                               ops/T22-FEE-ASSET-RECEIPT-2026-11-02.json
 *   state   <mint> <ownerPub> → read-only TLV + balances census
 *
 * Run from /opt/synapticchain/synaptic-fx-terminal: npx tsx scripts/t22-fee-asset.mts <cmd> …
 */
import { solanaBlockhash, solanaRpc, sendAndConfirmSolanaTx, b58decode } from "../../mcp/escrow-server/solana-tx.mjs";
import { loadKeypair } from "../../mcp/escrow-server/solana-tx.mjs";
import { signPtbTx, encodePtbMessage, unsignedPtbTx } from "../../mcp/ptb-controller/solana-ptb.mjs";
import { TOKEN_2022, deriveAssociatedTokenAddress, createIdempotentData, createIdempotentAccounts } from "../../mcp/ptb-controller/ata.mjs";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { chmodSync } from "node:fs";
import { dirname } from "node:path";

const RPC = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
if (!/devnet/.test(RPC)) {
  console.error(JSON.stringify({ error: `rpc_refused: DEVNET-ONLY by law (got ${RPC})` }));
  process.exit(1);
}
const CUSTODIAN = process.env.SOLANA_CUSTODIAN_KEY_FILE || "/root/.synaptic/vault/solana-custodian.json";
const MEMO_V2 = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const FEE_BPS = Number(process.env.T22_FEE_BPS || 50);          // 0.5%
const MAX_FEE = BigInt(process.env.T22_FEE_MAX_FEE || "1000000000000"); // 1e12 minor — never binds at our sizes
const DECIMALS = Number(process.env.T22_FEE_DECIMALS || 6);
const MINT_TLV_BASE = 166; // 82 base + 83 pad + 1 account_type byte; TLV records start here (PROVEN live)

async function rpc(method: string, params: unknown[]) {
  const body: any = await solanaRpc(method, params);
  if (!body || body.error) throw new Error(`rpc_${method}: ${JSON.stringify(body?.error ?? body).slice(0, 300)}`);
  return body.result;
}

// ---- wire builders ---------------------------------------------------------
const u32le = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64le = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const u16le = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const coptionSome = (pub32: Buffer) => Buffer.concat([Buffer.from([1]), pub32]); // spl-token packs COption as a 1-byte flag + 32B key on the INSTRUCTION wire (account TLV keeps 4-byte PodCOption)
const coptionNone = () => Buffer.from([0]);

function sysCreateAccount(payerPub: string, newAccountPub: string, lamports: bigint, space: number, ownerB58: string) {
  return {
    programId: "11111111111111111111111111111111",
    keys: [
      { pubkey: payerPub, isSigner: true, isWritable: true },
      { pubkey: newAccountPub, isSigner: true, isWritable: true },
    ],
    data: Buffer.concat([u32le(0), u64le(lamports), u64le(BigInt(space)), b58decode(ownerB58)]),
  };
}

function initTransferFeeConfigIx(mintPub: string, authorityPub32: Buffer, feeBps: number) {
  // tag 26 = TransferFeeExtension family; first data byte AFTER 26 is the
  // sub-instruction u8 — 0 = InitializeTransferFeeConfig. Omitting it makes
  // the COption flag parse as sub-ix 1 (TransferCheckedWithFee) and devnet
  // refuses with NotEnoughAccountKeys (proven live in the first simulate).
  // Layout after [26, 0]: transfer_fee_config_authority COption,
  // withdraw_withheld_authority COption, transfer_fee_basis_points u16,
  // maximum_fee u64 — both authorities Some().
  return {
    programId: TOKEN_2022,
    keys: [{ pubkey: mintPub, isSigner: false, isWritable: false }],
    data: Buffer.concat([
      Buffer.from([26, 0]),
      coptionSome(authorityPub32), coptionSome(authorityPub32),
      u16le(feeBps), u64le(MAX_FEE),
    ]),
  };
}

function initMint2Ix(mintPub: string, authorityPub32: Buffer) {
  return {
    programId: TOKEN_2022,
    keys: [{ pubkey: mintPub, isSigner: false, isWritable: false }],
    data: Buffer.concat([Buffer.from([20, DECIMALS]), authorityPub32, Buffer.from([1]), authorityPub32]),
  };
}

function mintToIx(mint: string, dest: string, authority: string, amount: bigint) {
  return {
    programId: TOKEN_2022,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false }, // custodian = payer → header index-0 signer (live-proven shape)
    ],
    data: Buffer.concat([Buffer.from([7]), u64le(amount)]),
  };
}

function transferCheckedIx(source: string, mint: string, dest: string, owner: string, amount: bigint, decimals: number) {
  return {
    programId: TOKEN_2022,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([12]), u64le(amount), Buffer.from([decimals])]),
  };
}
const memoV2 = (text: string) => ({ programId: MEMO_V2, keys: [], data: Buffer.from(text, "utf8") });

// placeholder signature slots for simulateTransaction (sanitize demands the
// header's required sigs — N×64 zero bytes, no keys on any wire). Input is the
// unsignedPtbTx framing: [numSigs=0][v0 message 0x80…].
const wireForSim = (b64: string, sigs: number) => {
  const buf = Buffer.from(b64, "base64");
  const sigsCount = Buffer.from([sigs]);
  return Buffer.concat([sigsCount, Buffer.alloc(64 * sigs, 0), buf.subarray(1)]).toString("base64");
};

// multi-signer simulate wire — unsignedPtbTx hardcodes extraSigners: [] (its
// own guard refuses 2 signer keys loudly), so multi-signer PTBs frame through
// the same vendored encodePtbMessage + the same [numSigs][msg] framing.
function unsignedMultiSignerTx({ payerPubkey, blockhash, instructions, extraSignerPubkeys }: { payerPubkey: string; blockhash: string; instructions: any[]; extraSignerPubkeys: string[] }) {
  const msg = encodePtbMessage({ payerPubkey, extraSigners: extraSignerPubkeys.map((pubkey) => ({ pubkey })), accountKeys: [], blockhash, instructions });
  const tx = [0];
  tx.push(...Buffer.from(msg));
  return Buffer.from(tx).toString("base64");
}

async function simulateOrThrow(wireB64: string, sigs: number, what: string) {
  const sim = await rpc("simulateTransaction", [wireForSim(wireB64, sigs), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true }]);
  if (sim?.value?.err !== null && sim?.value?.err !== undefined) {
    throw new Error(`${what}_simulation_failed: ${JSON.stringify(sim.value.err).slice(0, 400)}\nlogs: ${(sim.value.logs || []).slice(-6).join(" | ")}`);
  }
  return sim;
}

// ---- reads -----------------------------------------------------------------
async function tokenBal(ata: string) {
  // ONE bounded backoff (3s) on connection-rate-limit refusals — probe-layer
  // mirror of the vendored transport-rung law; never a timeout band-aid
  let r: any;
  for (let tries = 0; ;) {
    try { r = await rpc("getTokenAccountBalance", [ata]); break; }
    catch (e: any) {
      if (String(e?.message ?? "").includes("429") && ++tries < 3) { await new Promise((res) => setTimeout(res, 3_000)); continue; }
      throw e;
    }
  }
  return BigInt(r.value.amount);
}
async function tokenBal2(ata: string) {
  const a = await tokenBal(ata);
  const b = await tokenBal(ata);
  if (a !== b) throw new Error(`unstable_balance_probe: ${a} vs ${b}`);
  return a;
}
function tlvCensus(data: Buffer, tlvBase: number) {
  const out: any[] = [];
  if (data.length <= tlvBase) return out;
  let off = tlvBase;
  while (off + 4 <= data.length) {
    const id = data.readUInt16LE(off), len = data.readUInt16LE(off + 2);
    if (id === 0) break; // Uninitialized record
    const body = data.subarray(off + 4, off + 4 + len);
    const rec: any = { id, name: id === 1 ? "TransferFeeConfig" : `ext_${id}`, bodyLen: len };
    // Deployed devnet TransferFeeConfig body (proven on the live mint):
    //   authority[0..32] withdraw_withheld[32..64] withheld_amount[64..72],
    //   then 2× TransferFee(18B): epoch(8) + maximum_fee(8) + basis_points(2)
    if (id === 1 && body.length >= 108) {
      rec.authority_set = !body.subarray(0, 32).every((b) => b === 0);
      rec.withdraw_authority_set = !body.subarray(32, 64).every((b) => b === 0);
      rec.withheld_amount = body.readBigUInt64LE(64).toString();
      rec.older = { epoch: body.readBigUInt64LE(72).toString(), max_fee: body.readBigUInt64LE(80).toString(), bps: body.readUInt16LE(88) };
      rec.newer = { epoch: body.readBigUInt64LE(90).toString(), max_fee: body.readBigUInt64LE(98).toString(), bps: body.readUInt16LE(106) };
    }
    if (id === 2 && body.length >= 8) {
      rec.withheld = body.readBigUInt64LE(0).toString(); // TransferFeeAmount.withheld_amount
    }
    out.push(rec); off += 4 + len;
  }
  return out;
}
function feeFromMintData(data: any) {
  const rec = tlvCensus(data, MINT_TLV_BASE).find((r) => r.id === 1) || null;
  return rec ? { fee_bps: rec.newer.bps, max_fee: rec.newer.max_fee, older: rec.older, newer: rec.newer } : null;
}
async function sendPtb(instructions: any[], extraSignerSeeds: Buffer[], what: string) {
  const custodian = loadKeypair(CUSTODIAN);
  const blockhash = await solanaBlockhash();
  // vendored contract: extraSigners are {seed: Buffer} — pubkey derived inside
  const signed = signPtbTx({ payer: { seed: custodian.seed }, blockhash, instructions, extraSigners: extraSignerSeeds.map((s) => ({ seed: Buffer.from(s) })) });
  return sendAndConfirmSolanaTx(signed, { timeoutMs: 60_000, confirmMs: 90_000 });
}

// ---- commands --------------------------------------------------------------
function require_b58(b: Buffer) {
  // base58 (same alphabet as vendored b58encode)
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + b.toString("hex")), s = "";
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const byte of b) { if (byte === 0) s = "1" + s; else break; }
  return s;
}
async function pub32FromFile(file: string) {
  const kf = readFileSync(file);
  if (kf.length !== 64) throw new Error(`key_file_malformed: ${file} is ${kf.length}B, want raw [seed(32)][pub(32)]`);
  return kf.subarray(32);
}
function seedFromFile(file: string) {
  return readFileSync(file).subarray(0, 32);
}
function custodianPub() { return loadKeypair(CUSTODIAN).pubkey; }
function custodianPub32() { return b58decode(custodianPub()); }

function cmdState(mint: string, ownerPub: string) {
  return (async () => {
    const acc = await rpc("getAccountInfo", [mint, { encoding: "base64" }]);
    if (acc.value === null) throw new Error(`mint_not_found:${mint}`);
    const data = Buffer.from(acc.value.data[0], "base64");
    const ata = deriveAssociatedTokenAddress(ownerPub, TOKEN_2022, mint);
    const ataAcc = await rpc("getAccountInfo", [ata, { encoding: "base64" }]);
    const ataData = ataAcc.value ? Buffer.from(ataAcc.value.data[0], "base64") : Buffer.alloc(0);
    const bal = ataAcc.value ? await tokenBal2(ata) : 0n;
    const fee = feeFromMintData(data);
    console.log(JSON.stringify({
      mint, mint_space: data.length, decimals: data[44],
      mint_extensions: tlvCensus(data, MINT_TLV_BASE),
      fee_config_from_mint: fee,
      ata, ata_exists: !!ataAcc.value, ata_balance: bal.toString(),
      ata_extensions: ataAcc.value ? tlvCensus(ataData, MINT_TLV_BASE) : [],
      withheld_fee_note: "withheld fees accumulate in dest TransferFeeAmount; harvest = WithdrawWithheldTokensFromMint by custodian",
    }, null, 2));
  })();
}

async function cmdMint(mintKeyFile: string) {
  if (!existsSync(mintKeyFile)) throw new Error(`mint_key_missing: ${mintKeyFile} (run keygen first)`);
  const pub32 = await pub32FromFile(mintKeyFile);
  const mintPub = require_b58(pub32);
  const auth32 = custodianPub32();
  // mint space: 166 (82 base + 83 pad + 1 account_type) + 2B type + 2B len +
  // 108B TransferFeeConfig body = 278 EXACTLY — proven live 2026-11-02
  // (anything smaller gets InvalidAccountData from init_extension);
  // T22_SPACE still allows an override sweep.
  const space = Number(process.env.T22_SPACE || 278);
  const rent = BigInt((await rpc("getMinimumBalanceForRentExemption", [space])) as unknown as number);
  const createIx = sysCreateAccount(custodianPub(), mintPub, rent, space, TOKEN_2022);
  const feeIx = initTransferFeeConfigIx(mintPub, auth32, FEE_BPS);
  const noInit = !!process.env.T22_SIM_NO_INIT;
  const mint2Ix = initMint2Ix(mintPub, auth32);
  const allIxs = noInit ? [memoV2("X402:T22-FEE-ASSET-CREATE"), createIx, feeIx] : [memoV2("X402:T22-FEE-ASSET-CREATE"), createIx, feeIx, mint2Ix];

  // SIMULATE the full create PTB first — 2 signers (payer + mint keypair)
  const blockhash = await solanaBlockhash();
  const unsigned = unsignedMultiSignerTx({ payerPubkey: custodianPub(), blockhash, instructions: allIxs, extraSignerPubkeys: [mintPub] });
  await simulateOrThrow(unsigned, 2, "mint_create");
  if (process.env.T22_SIM_ONLY) {
    console.log(JSON.stringify({ ok: true, simulate_only: true, space, command: "mint", ixs: allIxs.length }));
    return;
  }

  const sig = await sendPtb(allIxs as any, [seedFromFile(mintKeyFile)], "mint_create");
  const mintDataRb = Buffer.from((await rpc("getAccountInfo", [mintPub, { encoding: "base64" }])).value.data[0], "base64");
  const tlv = tlvCensus(mintDataRb, MINT_TLV_BASE);
  const feeRb = feeFromMintData(mintDataRb);
  console.log(JSON.stringify({
    ok: true, command: "mint", mint: mintPub, signature: typeof sig === "string" ? sig : JSON.stringify(sig),
    mint_space: mintDataRb.length, decimals: mintDataRb[44],
    mint_extensions: tlv,
    fee_bps_from_mint_config: feeRb?.fee_bps ?? null,
    max_fee_from_mint_config: feeRb?.max_fee ?? null,
    law: "corridor records fee_bps from the mint's OWN config — this value is the only authority",
  }, null, 2));
}

async function cmdFund(mint: string, ownerPub: string, amountMinor: bigint) {
  const ata = deriveAssociatedTokenAddress(ownerPub, TOKEN_2022, mint);
  const ataIx = {
    programId: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    keys: createIdempotentAccounts({ payerPubkey: custodianPub(), ataB58: ata, walletB58: ownerPub, tokenProgramB58: TOKEN_2022, mintB58: mint }).map((k: any) => ({ pubkey: k.pubkey, isSigner: k.isSigner, isWritable: k.isWritable })),
    data: createIdempotentData(),
  };
  const mintTo = mintToIx(mint, ata, custodianPub(), amountMinor);
  const blockhash = await solanaBlockhash();
  const unsigned = unsignedPtbTx({ payerPubkey: custodianPub(), blockhash, instructions: [ataIx, mintTo] });
  await simulateOrThrow(unsigned, 1, "fund");
  const sig = await sendPtb([ataIx, mintTo], [], "fund");
  console.log(JSON.stringify({ ok: true, command: "fund", mint, ata, minted_minor: amountMinor.toString(), signature: typeof sig === "string" ? sig : JSON.stringify(sig), balance: (await tokenBal2(ata)).toString() }, null, 2));
}

async function cmdProof(mint: string, recipientPub: string) {
  const custPub = custodianPub();
  const dec = Buffer.from((await rpc("getAccountInfo", [mint, { encoding: "base64" }])).value.data[0], "base64")[44];
  const custAta = deriveAssociatedTokenAddress(custPub, TOKEN_2022, mint);
  const recipAta = deriveAssociatedTokenAddress(recipientPub, TOKEN_2022, mint);
  // recipient ATA exists (idempotent create), custodian pays rent
  const idemAccs = createIdempotentAccounts({ payerPubkey: custPub, ataB58: recipAta, walletB58: recipientPub, tokenProgramB58: TOKEN_2022, mintB58: mint }).map((k: any) => ({ pubkey: k.pubkey, isSigner: k.isSigner, isWritable: k.isWritable }));
  const ataIx = { programId: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", keys: idemAccs, data: createIdempotentData() };
  const blockhash0 = await solanaBlockhash();
  const u0 = unsignedPtbTx({ payerPubkey: custPub, blockhash: blockhash0, instructions: [ataIx] });
  await simulateOrThrow(u0, 1, "recipient_ata");
  await sendPtb([ataIx], [], "recipient_ata");

  const AMT = 100_000_000n; // 100 tokens — divisor-exact at bps 50 → fee 500_000
  const expectedFee = AMT * BigInt(FEE_BPS) / 10_000n;

  // ---- LEG 1: custodian → recipient ---------------------------------------
  // Evidence law: every landed leg signature is appended to a JSONL log the
  // MOMENT it confirms — a later crash can never leave a leg unrecorded
  // (2026-11-02 lesson: run-1's leg-1 landed, then the leg-2 sim 429'd, and
  // the transfer was unacknowledged until run-2's ledger reconciliation).
  const legLog = "/opt/synapticchain/ops/t22-fee-proof-legs-2026-11-02.jsonl";
  const recLeg = (what: string, sig: any) => {
    appendFileSync(legLog, JSON.stringify({
      ts: new Date().toISOString(), mint, what,
      signature: typeof sig === "string" ? sig : sig?.signature ?? JSON.stringify(sig),
    }) + "\n", { mode: 0o644 });
  };
  const recSeedFile = process.env.T22_RECIPIENT_KEY_FILE;
  if (!recSeedFile) throw new Error("T22_RECIPIENT_KEY_FILE required for leg-2 signature");
  // withheld-fee totals (both ATAs' TransferFeeAmount records) at run start
  // and after leg-2 — the ledger-close check needs the run's own delta
  const withheldAt = async (ata: string) =>
    tlvCensus(Buffer.from((await rpc("getAccountInfo", [ata, { encoding: "base64" }])).value?.data?.[0] ?? "", "base64"), MINT_TLV_BASE)
      .filter((r) => r.id === 2).reduce((s, r) => s + BigInt(r.withheld ?? "0"), 0n);
  const withheldPre = (await withheldAt(recipAta)) + (await withheldAt(custAta));
  // per-leg baselines read FRESH immediately before each leg (never carried
  // across legs — run-1/run-2 pollution lesson)
  const pre1C = await tokenBal2(custAta), pre1R = await tokenBal2(recipAta);
  const leg1 = transferCheckedIx(custAta, mint, recipAta, custPub, AMT, dec);
  const bh1 = await solanaBlockhash();
  const u1 = unsignedPtbTx({ payerPubkey: custPub, blockhash: bh1, instructions: [memoV2("X402:T22-FEE-PROOF-LEG1"), leg1] });
  await simulateOrThrow(u1, 1, "leg1_transfer");
  const sig1 = await sendPtb([memoV2("X402:T22-FEE-PROOF-LEG1"), leg1], [], "leg1");
  recLeg("leg1:custodian->recipient", sig1);
  const post1C = await tokenBal2(custAta), post1R = await tokenBal2(recipAta);
  const deltaR1 = post1R - pre1R, deltaC1 = post1C - pre1C;

  // ---- LEG 2: recipient → custodian (recipient signs via extraSigner) -----
  const recipSeed = seedFromFile(recSeedFile);
  const recipPubFromFile = require_b58(readFileSync(recSeedFile).subarray(32));
  if (recipPubFromFile !== recipientPub) throw new Error(`recipient_key_mismatch: file derives ${recipPubFromFile}, asked ${recipientPub}`);
  const pre2C = await tokenBal2(custAta), pre2R = await tokenBal2(recipAta);
  const leg2 = transferCheckedIx(recipAta, mint, custAta, recipientPub, AMT, dec);
  const bh2 = await solanaBlockhash();
  const u2 = unsignedMultiSignerTx({ payerPubkey: custPub, blockhash: bh2, instructions: [memoV2("X402:T22-FEE-PROOF-LEG2"), leg2], extraSignerPubkeys: [recipientPub] });
  await simulateOrThrow(u2, 2, "leg2_transfer"); // 2 sigs: payer + recipient
  const sig2 = await sendPtb([memoV2("X402:T22-FEE-PROOF-LEG2"), leg2], [recipSeed], "leg2");
  recLeg("leg2:recipient->custodian", sig2);
  const post2C = await tokenBal2(custAta), post2R = await tokenBal2(recipAta);
  // leg-2 deltas measured against FRESH pre-leg-2 baselines
  const deltaR2 = post2R - pre2R, deltaC2 = post2C - pre2C;

  const mintData = Buffer.from((await rpc("getAccountInfo", [mint, { encoding: "base64" }])).value.data[0], "base64");
  const feeFromMint = feeFromMintData(mintData);
  if (!feeFromMint) throw new Error("mint_has_no_transfer_fee_config");
  const fee_bps_from_mint = feeFromMint.fee_bps;
  const withheldPost = (await withheldAt(recipAta)) + (await withheldAt(custAta));
  const withheldDelta = withheldPost - withheldPre;
  // mirror semantics (proven live 2026-11-02): BOTH legs — source −AMT,
  // dest +(AMT−fee), fee withheld into the DESTINATION's TransferFeeAmount
  const leg1_pass = deltaC1 === -AMT && deltaR1 === AMT - expectedFee;
  const leg2_pass = deltaR2 === -AMT && deltaC2 === AMT - expectedFee;
  // ledger-close: every moved token accounted for — balance deltas plus the
  // run's withheld-fee delta sum to zero (fees leave circulating supply into
  // withheld amounts, harvestable by the custodian)
  const ledger_close = deltaC1 + deltaC2 + deltaR1 + deltaR2 + withheldDelta === 0n;
  const verdict = {
    deltaR1: deltaR1.toString(), deltaC1: deltaC1.toString(), deltaR2: deltaR2.toString(), deltaC2: deltaC2.toString(),
    expected_transfer_minor: AMT.toString(), expected_fee_minor: expectedFee.toString(),
    fee_bps_from_mint_config: fee_bps_from_mint,
    withheld_pre: withheldPre.toString(), withheld_post: withheldPost.toString(), withheld_delta: withheldDelta.toString(),
    ledger_closes: ledger_close,
    leg1_pass, leg2_pass,
  };
  const receipt = {
    probe: "t22-fee-asset-proof", date: "2026-11-02", rail: "Solana DEVNET", law: "protocol-level fee, proven by balance deltas ×2 + ledger-close, never by convention",
    mint, decimals: dec, fee_bps_from_mint_config: fee_bps_from_mint,
    custodian_ata: custAta, recipient: recipientPub, recipient_ata: recipAta,
    leg1: { direction: "custodian→recipient", amount_minor: AMT.toString(), expected_dest_delta: (AMT - expectedFee).toString(), cust_delta: deltaC1.toString(), dest_delta: deltaR1.toString(), signature: sig1, pass: verdict.leg1_pass },
    leg2: { direction: "recipient→custodian", amount_minor: AMT.toString(), expected_dest_delta: (AMT - expectedFee).toString(), cust_delta: deltaC2.toString(), dest_delta: deltaR2.toString(), signature: sig2, pass: verdict.leg2_pass },
  };
  const ok = verdict.leg1_pass && verdict.leg2_pass && ledger_close;
  if (!ok) {
    (receipt as any).honest_fail = { verdict, note: "deltas did not match the mint's own config — NO wire claim" };
    console.error(JSON.stringify(receipt, null, 2));
    process.exit(1);
  }
  const receiptPath = "/opt/synapticchain/ops/T22-FEE-ASSET-RECEIPT-2026-11-02.json";
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify({ ...receipt, ok: true, receipt_saved: receiptPath }, null, 2));
}

const [cmd, ...args] = process.argv.slice(2);
const dispatch: Record<string, () => any> = {
  mint: () => cmdMint(args[0]),
  fund: () => cmdFund(args[0], args[1], BigInt(args[2])),
  proof: () => cmdProof(args[0], args[1]),
  state: () => (cmdState(args[0], args[1])),
};
if (!cmd) {
  console.error(JSON.stringify({ error: "usage: t22-fee-asset.mts <keygen <file> | mint <mintKeyFile> | fund <mint> <ownerPub> <minor> | proof <mint> <recipientPub> | state <mint> <ownerPub>" }));
  process.exit(1);
}
// keygen (raw-64 [seed][pub] file — the ousd-estate-mint.mjs pattern):
if (cmd === "keygen") {
  (async () => {
    const { pubkeyFromSeed } = await import("../../mcp/ptb-controller/solana-ptb.mjs"); // b58 pubkey string
    const file = args[0];
    if (existsSync(file)) throw new Error(`mint_exists_refused: ${file} already on disk (never re-key)`);
    const seed = randomBytes(32);
    const pub = b58decode(pubkeyFromSeed(seed));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.concat([seed, Buffer.from(pub)]), { mode: 0o600 });
    chmodSync(file, 0o600);
    console.log(JSON.stringify({ ok: true, command: "keygen", file, pubkey: require_b58(Buffer.from(pub)) }));
  })().catch(fail);
} else {
  dispatch[cmd]().then((v) => { if (v !== undefined) console.log(JSON.stringify(v, null, 2)); }).catch(fail);
}
function fail(e: any) {
  console.error(JSON.stringify({ error: String((e && e.message) || e).slice(0, 500) }));
  process.exit(1);
}