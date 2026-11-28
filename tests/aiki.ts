import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Aiki } from "../target/types/aiki";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { expect } from "chai";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("aiki", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.Aiki as Program<Aiki>;
  const client = provider.wallet as anchor.Wallet;
  const connection = provider.connection;

  const jobPda = (jobId: number): PublicKey => {
    const [pda] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("job"),
        client.publicKey.toBuffer(),
        new anchor.BN(jobId).toBuffer("le", 8),
      ],
      program.programId
    );
    return pda;
  };

  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const amount = new anchor.BN(0.2 * LAMPORTS_PER_SOL);

  it("creates a job and funds the vault", async () => {
    const worker = Keypair.generate();
    const jobId = 1;
    const job = jobPda(jobId);
    const deadline = nowSeconds() + 3600;

    await program.methods
      .createJob(new anchor.BN(jobId), worker.publicKey, amount, new anchor.BN(deadline))
      .accountsPartial({
        job,
        client: client.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const jobAccount = await program.account.job.fetch(job);
    expect(jobAccount.client.toBase58()).to.equal(client.publicKey.toBase58());
    expect(jobAccount.worker.toBase58()).to.equal(worker.publicKey.toBase58());
    expect(jobAccount.amount.toString()).to.equal(amount.toString());
    expect(jobAccount.deadline.toString()).to.equal(deadline.toString());
    expect(jobAccount.status).to.have.property("funded");

    // The vault (the job account itself) actually holds the deposit,
    // on top of its rent exempt reserve.
    const vaultBalance = await connection.getBalance(job);
    expect(vaultBalance).to.be.greaterThan(amount.toNumber());
  });

  it("release pays the worker the full deposit", async () => {
    const worker = Keypair.generate();
    const jobId = 2;
    const job = jobPda(jobId);

    await program.methods
      .createJob(
        new anchor.BN(jobId),
        worker.publicKey,
        amount,
        new anchor.BN(nowSeconds() + 3600)
      )
      .accountsPartial({
        job,
        client: client.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const workerBefore = await connection.getBalance(worker.publicKey);
    const vaultBefore = await connection.getBalance(job);

    await program.methods
      .release()
      .accountsPartial({
        job,
        client: client.publicKey,
        worker: worker.publicKey,
      })
      .rpc();

    const workerAfter = await connection.getBalance(worker.publicKey);
    const vaultAfter = await connection.getBalance(job);
    expect(workerAfter - workerBefore).to.equal(amount.toNumber());
    expect(vaultBefore - vaultAfter).to.equal(amount.toNumber());

    const jobAccount = await program.account.job.fetch(job);
    expect(jobAccount.status).to.have.property("released");
    expect(jobAccount.settledAt.toNumber()).to.be.greaterThan(0);
  });

  it("refund before the deadline fails", async () => {
    const worker = Keypair.generate();
    const jobId = 3;
    const job = jobPda(jobId);

    await program.methods
      .createJob(
        new anchor.BN(jobId),
        worker.publicKey,
        amount,
        new anchor.BN(nowSeconds() + 3600)
      )
      .accountsPartial({
        job,
        client: client.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    let failed = false;
    try {
      await program.methods
        .refund()
        .accountsPartial({ job, client: client.publicKey })
        .rpc();
    } catch (err) {
      failed = true;
    }
    expect(failed).to.equal(true);

    const jobAccount = await program.account.job.fetch(job);
    expect(jobAccount.status).to.have.property("funded");
  });

  it("refund after the deadline returns the deposit", async () => {
    const worker = Keypair.generate();
    const jobId = 4;
    const job = jobPda(jobId);

    await program.methods
      .createJob(
        new anchor.BN(jobId),
        worker.publicKey,
        amount,
        new anchor.BN(nowSeconds() + 3)
      )
      .accountsPartial({
        job,
        client: client.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    // Still too early.
    let failedEarly = false;
    try {
      await program.methods
        .refund()
        .accountsPartial({ job, client: client.publicKey })
        .rpc();
    } catch (err) {
      failedEarly = true;
    }
    expect(failedEarly).to.equal(true);

    // Wait for the deadline to pass, then the refund goes through.
    await sleep(4500);

    const vaultBefore = await connection.getBalance(job);
    await program.methods
      .refund()
      .accountsPartial({ job, client: client.publicKey })
      .rpc();
    const vaultAfter = await connection.getBalance(job);
    expect(vaultBefore - vaultAfter).to.equal(amount.toNumber());

    const jobAccount = await program.account.job.fetch(job);
    expect(jobAccount.status).to.have.property("refunded");
    expect(jobAccount.settledAt.toNumber()).to.be.greaterThan(0);
  });
});
