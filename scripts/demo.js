// Aiki devnet demo.
//
// Runs the full escrow flow against Solana devnet with real transactions:
//
//   Flow 1: create a job, fund it, release the deposit to the worker.
//   Flow 2: create a job with a 5 second deadline, show that an early
//           refund is rejected, wait for the deadline, refund the client.
//
// Every step prints a Solana Explorer link (devnet). The job accounts are
// never closed, so the settled jobs stay readable on chain as the record.
//
// Usage:
//   solana config set --url https://api.devnet.solana.com
//   solana airdrop 2        (the demo wallet needs devnet SOL)
//   npm run demo
//
// The wallet defaults to ~/.config/solana/dev3pack-escrow-devnet.json.
// Override with DEMO_WALLET=/path/to/keypair.json and DEMO_RPC=<url>.

const anchor = require("@coral-xyz/anchor");
const { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } = require("@solana/web3.js");
const fs = require("fs");
const os = require("os");
const path = require("path");

const RPC = process.env.DEMO_RPC || "https://api.devnet.solana.com";
const WALLET_PATH =
  process.env.DEMO_WALLET ||
  path.join(os.homedir(), ".config", "solana", "dev3pack-escrow-devnet.json");
const AMOUNT = new anchor.BN(0.1 * LAMPORTS_PER_SOL);

const txLink = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const addrLink = (a) => `https://explorer.solana.com/address/${a}?cluster=devnet`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!fs.existsSync(WALLET_PATH)) {
    console.log(`Demo wallet not found at ${WALLET_PATH}`);
    console.log("Create one with: solana-keygen new -o " + WALLET_PATH);
    return;
  }
  const client = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_PATH, "utf8")))
  );
  const connection = new anchor.web3.Connection(RPC, "confirmed");
  // Confirm by HTTP polling instead of websocket subscription: some
  // networks and proxies break websocket connections, which makes the
  // default confirmation fail even when the transaction lands.
  connection.confirmTransaction = async (strategy) => {
    const sig = typeof strategy === "string" ? strategy : strategy.signature;
    const start = Date.now();
    while (Date.now() - start < 90000) {
      const { value } = await connection.getSignatureStatuses([sig]);
      const st = value && value[0];
      if (st) {
        if (st.err) {
          throw new Error("Transaction failed on chain: " + JSON.stringify(st.err));
        }
        if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
          return { context: { slot: st.slot }, value: { err: null } };
        }
      }
      await sleep(1500);
    }
    throw new Error("Transaction was not confirmed in 90 seconds: " + sig);
  };
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(client), {
    commitment: "confirmed",
  });
  const idl = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "target", "idl", "aiki.json"), "utf8")
  );
  const program = new anchor.Program(idl, provider);

  console.log("Aiki devnet demo");
  console.log("Program:", program.programId.toBase58(), addrLink(program.programId.toBase58()));
  console.log("Client: ", client.publicKey.toBase58());

  const balance = await connection.getBalance(client.publicKey);
  console.log("Client balance:", balance / LAMPORTS_PER_SOL, "devnet SOL");
  if (balance < 0.5 * LAMPORTS_PER_SOL) {
    console.log("Not enough devnet SOL. Fund the wallet first: solana airdrop 2");
    return;
  }

  const jobPda = (jobId) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("job"), client.publicKey.toBuffer(), new anchor.BN(jobId).toBuffer("le", 8)],
      program.programId
    )[0];

  const createJob = async (jobId, worker, deadlineSeconds) => {
    const job = jobPda(jobId);
    const sig = await program.methods
      .createJob(new anchor.BN(jobId), worker, AMOUNT, new anchor.BN(deadlineSeconds))
      .accounts({ job, client: client.publicKey, systemProgram: SystemProgram.programId })
      .rpc();
    console.log(`  funded job ${jobId}:`, txLink(sig));
    console.log(`  job account:`, addrLink(job.toBase58()));
    return job;
  };

  const now = () => Math.floor(Date.now() / 1000);
  // Random job ids, so rerunning the demo never collides with old jobs.
  const base = Math.floor(Math.random() * 1_000_000_000);

  console.log("\nFlow 1: fund a job and release the deposit to the worker");
  const worker1 = Keypair.generate().publicKey;
  const job1 = await createJob(base + 1, worker1, now() + 3600);
  const workerBefore = await connection.getBalance(worker1);
  const releaseSig = await program.methods
    .release()
    .accounts({ job: job1, client: client.publicKey, worker: worker1 })
    .rpc();
  const workerAfter = await connection.getBalance(worker1);
  console.log("  release tx:", txLink(releaseSig));
  console.log(
    `  worker received ${(workerAfter - workerBefore) / LAMPORTS_PER_SOL} SOL. Job 1 is settled.`
  );

  console.log("\nFlow 2: fund a job, early refund is rejected, refund after the deadline");
  const worker2 = Keypair.generate().publicKey;
  const job2 = await createJob(base + 2, worker2, now() + 5);
  try {
    await program.methods.refund().accounts({ job: job2, client: client.publicKey }).rpc();
    console.log("  unexpected: the early refund went through");
  } catch (err) {
    console.log("  early refund rejected by the program, as designed (deadline not reached).");
  }
  console.log("  waiting for the deadline to pass...");
  await sleep(7000);
  const refundSig = await program.methods
    .refund()
    .accounts({ job: job2, client: client.publicKey })
    .rpc();
  console.log("  refund tx:", txLink(refundSig));

  console.log("\nThe settled job records, readable by anyone:");
  for (const [label, job] of [["Job 1", job1], ["Job 2", job2]]) {
    const record = await program.account.job.fetch(job);
    console.log(
      `  ${label}: status=${JSON.stringify(record.status)} amount=${
        record.amount.toNumber() / LAMPORTS_PER_SOL
      } SOL worker=${record.worker.toBase58()}`
    );
    console.log(`    ${addrLink(job.toBase58())}`);
  }
  console.log("\nDone. The settled jobs are provable because the money actually moved.");
}

main().catch((err) => {
  console.error("Demo failed:", err.message || err);
  process.exit(1);
});
