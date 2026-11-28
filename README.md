# Aiki

Escrow a payment for a job on Solana, and the settled job is provable because the money actually moved.

Aiki is a mini escrow program for Solana devnet, built with Anchor. A client locks SOL for a named worker. The client releases the payment when the job is done. If the deadline passes first, the client takes the deposit back. Every job lives in its own on-chain account that is never closed, so a settled job stays readable by anyone: who hired whom, for how much, and how it ended.

## How it works

One program, three instructions, one account per job.

- `create_job(job_id, worker, amount, deadline)`: creates the job account (a PDA seeded by the client and the job id) and deposits `amount` lamports into it in the same transaction. The job account itself is the vault.
- `release()`: the client sends the full deposit from the job account to the worker. Allowed at any time while the job is funded.
- `refund()`: the client takes the full deposit back. The program rejects it until the deadline recorded in the job account has passed.

The job account stores the client, the worker, the job id, the amount, the deadline, the creation time, the settlement time, and the final status: Funded, Released, or Refunded. Because the account is never closed, that record is the proof. It exists because money moved through the program, not because anyone filled in a form.

## Program

- Network: Solana devnet only. No mainnet, no real funds.
- Program ID: `GM3U8hCuJRnWAFztc9dKzzuyrUeuhVYTAuKvkDNKers8`
- Explorer: https://explorer.solana.com/address/GM3U8hCuJRnWAFztc9dKzzuyrUeuhVYTAuKvkDNKers8?cluster=devnet

## Live proof on devnet

Settled jobs from a full demo run on 28 Nov 2026. Open them on the Explorer and read the record yourself:

- Job settled by release (worker paid 0.1 SOL in full): https://explorer.solana.com/address/7RMdnaPwZuyKQnV2jK8Ud5L7W2jyyWbyEMwNSuFQnWWm?cluster=devnet
- Job settled by refund (an early refund was rejected by the program first; the refund landed after the deadline): https://explorer.solana.com/address/DvSVwRfcrbqJzALujYbd6oxHmFE4TLEcsXLuSrE7ksBi?cluster=devnet

Run the same flow yourself with `npm run demo` (needs a funded devnet wallet, see the script header).

## Run it in 10 minutes

You need Rust, the Solana CLI (4.x), Anchor CLI (0.31.x), and Node.js (20+) with npm.

```bash
npm install
anchor build
```

Check the program logic right away, with no validator and no network. This executes the real compiled program in LiteSVM and runs four checks: funding works, release pays the worker in full, a refund before the deadline is rejected, and a refund after the deadline returns the deposit.

```bash
npm run verify
```

Expected output: `4 passing`.

The same four checks also exist as a standard Anchor test suite:

```bash
anchor test
```

That suite needs `solana-test-validator` to run on your machine.

## Deploy to devnet and run the demo

```bash
solana config set --url https://api.devnet.solana.com
solana-keygen new -o ~/.config/solana/dev3pack-escrow-devnet.json
solana airdrop 2
anchor deploy --provider.cluster devnet
npm run demo
```

The demo runs the whole flow with real devnet transactions. Flow 1 funds a job and releases the deposit to a worker. Flow 2 funds a job with a 5 second deadline, shows the program rejecting an early refund, waits, and refunds the client. Every step prints a Solana Explorer link, and the demo ends by reading the two settled job accounts back from the chain.

## Check a settled job yourself

Open any job account link the demo prints in Solana Explorer (devnet) to read its fields, or confirm the account and its balance from the CLI:

```bash
solana account <JOB_ACCOUNT_ADDRESS> --url https://api.devnet.solana.com
```

If the status says Released, the worker was paid the amount shown. If it says Refunded, the deadline passed and the client got the deposit back. The transactions on the same account show the money moving.

## Layout

- `programs/aiki/src/lib.rs`: the whole program, about 200 lines.
- `tests/aiki.ts`: the Anchor test suite (localnet).
- `scripts/verify-litesvm.ts`: the same four checks, executed in process with LiteSVM.
- `scripts/demo.js`: the devnet demo described above.
- `Anchor.toml`: the program id is registered for localnet and devnet.

## Safety notes

- Devnet only. The SOL involved is test money from the faucet.
- No keypair is committed to this repo. Program keypairs live under `target/` (gitignored) and wallet keypairs live outside the repo. The `.gitignore` also blocks `*-keypair.json` files anywhere else, just in case.
- The program has no admin keys, no upgrade of state after the fact, and no way to move a deposit anywhere except to the worker (release) or back to the client (refund after the deadline).

## License

ISC
