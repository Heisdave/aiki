// In-process verification for Aiki, using LiteSVM.
//
// This runs the same four checks as the main test suite
// (tests/aiki.ts) without needing a local validator or a network.
// It loads the exact program binary from target/deploy and executes it
// in LiteSVM, which tracks the current Solana runtime (SBPF v3 included).
// Transactions are built with @solana/kit, which LiteSVM 1.x expects.
//
// Run it with:
//
//   npx ts-mocha -p ./tsconfig.json -t 1000000 scripts/verify-litesvm.ts
//
// The canonical suite is still `anchor test` (see the README).

import { LiteSVM, Clock, FailedTransactionMetadata } from "litesvm";
import { BorshAccountsCoder, BorshInstructionCoder, BN } from "@coral-xyz/anchor";
import {
  AccountRole,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";

const idl = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "target", "idl", "aiki.json"), "utf8")
);
const PROGRAM_ID = new PublicKey(idl.address);
const PROGRAM_ADDRESS = PROGRAM_ID.toBase58() as Address;
const ixCoder = new BorshInstructionCoder(idl);
const accountsCoder = new BorshAccountsCoder(idl);

type KitIx = {
  programAddress: Address;
  accounts: { address: Address; role: AccountRole }[];
  data: Uint8Array;
};

describe("aiki (litesvm verification)", () => {
  let svm: LiteSVM;
  let clientSigner: KeyPairSigner;
  const client = Keypair.generate();
  const amount = new BN(0.2 * LAMPORTS_PER_SOL);

  const addr = (key: PublicKey): Address => key.toBase58() as Address;

  const jobPda = (jobId: number): PublicKey => {
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("job"), client.publicKey.toBuffer(), new BN(jobId).toBuffer("le", 8)],
      PROGRAM_ID
    );
    return pda;
  };

  const chainNow = (): number => Number(svm.getClock().unixTimestamp);
  const balance = (key: PublicKey): number =>
    Number(svm.getBalance(addr(key)) ?? 0n);

  const fetchJob = (job: PublicKey): any => {
    const acc: any = svm.getAccount(addr(job));
    if (!acc || acc.exists === false) throw new Error("job account not found");
    return accountsCoder.decode("Job", Buffer.from(acc.data));
  };

  const send = async (ix: KitIx): Promise<any> => {
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(clientSigner, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1_000_000n },
          m
        ),
      (m) => appendTransactionMessageInstruction(ix, m)
    );
    const signed = await signTransactionMessageWithSigners(message);
    const res = svm.sendTransaction(signed);
    if (res instanceof FailedTransactionMetadata) {
      console.log("    tx failed:", JSON.stringify(res.err()));
      console.log("    logs:", res.meta().logs());
    }
    return res;
  };

  const createJobIx = (jobId: number, worker: PublicKey, deadline: number) => {
    const job = jobPda(jobId);
    const ix: KitIx = {
      programAddress: PROGRAM_ADDRESS,
      accounts: [
        { address: addr(job), role: AccountRole.WRITABLE },
        { address: addr(client.publicKey), role: AccountRole.WRITABLE_SIGNER },
        { address: addr(SystemProgram.programId), role: AccountRole.READONLY },
      ],
      data: new Uint8Array(
        ixCoder.encode("create_job", {
          job_id: new BN(jobId),
          worker,
          amount,
          deadline: new BN(deadline),
        })
      ),
    };
    return { job, ix };
  };

  const refundIx = (job: PublicKey): KitIx => ({
    programAddress: PROGRAM_ADDRESS,
    accounts: [
      { address: addr(job), role: AccountRole.WRITABLE },
      { address: addr(client.publicKey), role: AccountRole.WRITABLE_SIGNER },
    ],
    data: new Uint8Array(ixCoder.encode("refund", {})),
  });

  before(async () => {
    svm = new LiteSVM();
    svm.addProgram(
      PROGRAM_ADDRESS,
      fs.readFileSync(path.join(process.cwd(), "target", "deploy", "aiki.so"))
    );
    clientSigner = await createKeyPairSignerFromBytes(client.secretKey);
    svm.airdrop(addr(client.publicKey), BigInt(10 * LAMPORTS_PER_SOL) as any);
    // LiteSVM starts its clock at timestamp 0. Set it to real time so
    // deadlines and settled_at behave the way they do on a live cluster.
    const clock = svm.getClock();
    svm.setClock(
      new Clock(
        clock.slot,
        clock.epochStartTimestamp,
        clock.epoch,
        clock.leaderScheduleEpoch,
        BigInt(Math.floor(Date.now() / 1000))
      )
    );
  });

  it("creates a job and funds the vault", async () => {
    const worker = Keypair.generate();
    const deadline = chainNow() + 3600;
    const { job, ix } = createJobIx(1, worker.publicKey, deadline);

    const res = await send(ix);
    expect(res).to.not.be.instanceOf(FailedTransactionMetadata);

    const jobAccount = fetchJob(job);
    expect(jobAccount.client.toBase58()).to.equal(client.publicKey.toBase58());
    expect(jobAccount.worker.toBase58()).to.equal(worker.publicKey.toBase58());
    expect(jobAccount.amount.toString()).to.equal(amount.toString());
    expect(jobAccount.status).to.have.property("Funded");
    expect(balance(job)).to.be.greaterThan(amount.toNumber());
  });

  it("release pays the worker the full deposit", async () => {
    const worker = Keypair.generate();
    const { job, ix } = createJobIx(2, worker.publicKey, chainNow() + 3600);
    expect(await send(ix)).to.not.be.instanceOf(FailedTransactionMetadata);

    const workerBefore = balance(worker.publicKey);
    const vaultBefore = balance(job);

    const releaseIx: KitIx = {
      programAddress: PROGRAM_ADDRESS,
      accounts: [
        { address: addr(job), role: AccountRole.WRITABLE },
        { address: addr(client.publicKey), role: AccountRole.READONLY_SIGNER },
        { address: addr(worker.publicKey), role: AccountRole.WRITABLE },
      ],
      data: new Uint8Array(ixCoder.encode("release", {})),
    };
    expect(await send(releaseIx)).to.not.be.instanceOf(FailedTransactionMetadata);

    expect(balance(worker.publicKey) - workerBefore).to.equal(amount.toNumber());
    expect(vaultBefore - balance(job)).to.equal(amount.toNumber());

    const jobAccount = fetchJob(job);
    expect(jobAccount.status).to.have.property("Released");
    expect(jobAccount.settled_at.toNumber()).to.be.greaterThan(0);
  });

  it("refund before the deadline fails", async () => {
    const worker = Keypair.generate();
    const { job, ix } = createJobIx(3, worker.publicKey, chainNow() + 3600);
    expect(await send(ix)).to.not.be.instanceOf(FailedTransactionMetadata);

    const res = await send(refundIx(job));
    expect(res).to.be.instanceOf(FailedTransactionMetadata);

    const jobAccount = fetchJob(job);
    expect(jobAccount.status).to.have.property("Funded");
  });

  it("refund after the deadline returns the deposit", async () => {
    const worker = Keypair.generate();
    const deadline = chainNow() + 3;
    const { job, ix } = createJobIx(4, worker.publicKey, deadline);
    expect(await send(ix)).to.not.be.instanceOf(FailedTransactionMetadata);

    // Still too early.
    expect(await send(refundIx(job))).to.be.instanceOf(FailedTransactionMetadata);

    // Move the chain clock past the deadline, and expire the blockhash
    // so the retried refund is not rejected as a duplicate transaction.
    svm.expireBlockhash();
    const clock = svm.getClock();
    svm.setClock(
      new Clock(
        clock.slot + 100n,
        clock.epochStartTimestamp,
        clock.epoch,
        clock.leaderScheduleEpoch,
        BigInt(deadline + 10)
      )
    );

    const vaultBefore = balance(job);
    expect(await send(refundIx(job))).to.not.be.instanceOf(FailedTransactionMetadata);
    expect(vaultBefore - balance(job)).to.equal(amount.toNumber());

    const jobAccount = fetchJob(job);
    expect(jobAccount.status).to.have.property("Refunded");
    expect(jobAccount.settled_at.toNumber()).to.be.greaterThan(0);
  });
});
