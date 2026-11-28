// Repair the Aiki deploy buffer on devnet: diff buffer bytes against aiki.so,
// rewrite only the mismatched chunks, patiently, one at a time.
// Usage: node scripts/repair-buffer.js [--write]
const fs = require("fs");
const path = require("path");
const {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} = require("@solana/web3.js");

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
function writeIx(buffer, authority, offset, bytes) {
  const data = Buffer.alloc(4 + 4 + 8 + bytes.length);
  data.writeUInt32LE(1, 0);
  data.writeUInt32LE(offset, 4);
  data.writeBigUInt64LE(BigInt(bytes.length), 8);
  Buffer.from(bytes).copy(data, 16);
  return new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  });
}

// Send and confirm over HTTP only. The sandbox proxy breaks websocket
// subscriptions, which is what sendAndConfirmTransaction relies on.
async function sendHttp(conn, tx, signers) {
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
  });
  for (let i = 0; i < 40; i++) {
    const st = await conn.getSignatureStatus(sig, {
      searchTransactionHistory: false,
    });
    if (st && st.value) {
      if (st.value.err) throw new Error(`tx failed: ${JSON.stringify(st.value.err)}`);
      if (
        st.value.confirmationStatus === "confirmed" ||
        st.value.confirmationStatus === "finalized"
      )
        return sig;
    }
    await sleep(2000);
  }
  throw new Error("confirmation timeout for " + sig);
}

const RPC = "https://api.devnet.solana.com";
const BUFFER = new PublicKey("EsNpEPAL1yCwLUdLYL4fXsxsB4c7djFWfCS5YAPwmzqR");
const WALLET_PATH = path.join(
  process.env.HOME,
  ".config/solana/dev3pack-escrow-devnet.json"
);
const SO_PATH = path.join(__dirname, "..", "target", "deploy", "aiki.so");
const CHUNK = 900;
const DO_WRITE = process.argv.includes("--write");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const wallet = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_PATH, "utf8")))
  );
  const file = fs.readFileSync(SO_PATH);
  const info = await conn.getAccountInfo(BUFFER, "confirmed");
  if (!info) throw new Error("buffer account not found");
  const raw = info.data;
  let offset = 0;
  if (raw.length === file.length + 37) offset = 37;
  else if (raw.length !== file.length)
    throw new Error(`unexpected buffer data length ${raw.length} vs file ${file.length}`);
  const body = raw.subarray(offset, offset + file.length);

  const bad = [];
  for (let start = 0; start < file.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, file.length);
    if (!body.subarray(start, end).equals(file.subarray(start, end))) {
      bad.push({ start, end });
    }
  }
  console.log(
    `file ${file.length} bytes, ${Math.ceil(file.length / CHUNK)} chunks, mismatched: ${bad.length}`
  );
  if (bad.length) {
    console.log(
      "mismatch ranges:",
      bad.map((b) => `${b.start}-${b.end}`).join(", ")
    );
  }
  if (!DO_WRITE || bad.length === 0) {
    console.log(bad.length === 0 ? "BUFFER COMPLETE" : "dry run only");
    return;
  }
  let done = 0;
  for (const { start, end } of bad) {
    const bytes = file.subarray(start, end);
    let ok = false;
    for (let attempt = 1; attempt <= 12 && !ok; attempt++) {
      try {
        const ix = writeIx(BUFFER, wallet.publicKey, start, bytes);
        const tx = new Transaction().add(ix);
        const sig = await sendHttp(conn, tx, [wallet]);
        console.log(`chunk @${start} written (attempt ${attempt}) ${sig}`);
        ok = true;
      } catch (e) {
        console.log(`chunk @${start} attempt ${attempt} failed: ${e.message}`);
        await sleep(5000 * attempt);
      }
    }
    if (!ok) throw new Error(`could not write chunk @${start} after retries`);
    done++;
    if (done % 10 === 0) await sleep(2000);
  }
  // final verification
  const info2 = await conn.getAccountInfo(BUFFER, "confirmed");
  const body2 = info2.data.subarray(offset, offset + file.length);
  console.log(body2.equals(file) ? "BUFFER COMPLETE AND VERIFIED" : "STILL MISMATCHED");
}

main().catch((e) => {
  console.error("FATAL", e.message);
  process.exit(1);
});
