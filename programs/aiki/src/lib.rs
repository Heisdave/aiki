use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Transfer};

declare_id!("GM3U8hCuJRnWAFztc9dKzzuyrUeuhVYTAuKvkDNKers8");

/// Aiki: a mini escrow for one job at a time.
///
/// A client creates a job for a named worker and deposits devnet SOL into
/// the job account in the same instruction. The client can release the
/// deposit to the worker at any time. If the deadline passes first, the
/// client can refund the deposit back. The job account is never closed,
/// so every settled job stays on chain as a checkable record: client,
/// worker, amount, deadline and final status are all in the account.
#[program]
pub mod aiki {
    use super::*;

    pub fn create_job(
        ctx: Context<CreateJob>,
        job_id: u64,
        worker: Pubkey,
        amount: u64,
        deadline: i64,
    ) -> Result<()> {
        require!(amount > 0, EscrowError::ZeroAmount);
        let clock = Clock::get()?;
        require!(deadline > clock.unix_timestamp, EscrowError::DeadlineInPast);

        // Deposit the client's SOL into the job account, which is the vault.
        let cpi_ctx = CpiContext::new(
            ctx.accounts.system_program.to_account_info(),
            Transfer {
                from: ctx.accounts.client.to_account_info(),
                to: ctx.accounts.job.to_account_info(),
            },
        );
        system_program::transfer(cpi_ctx, amount)?;

        let job = &mut ctx.accounts.job;
        job.client = ctx.accounts.client.key();
        job.worker = worker;
        job.job_id = job_id;
        job.amount = amount;
        job.deadline = deadline;
        job.created_at = clock.unix_timestamp;
        job.settled_at = 0;
        job.status = JobStatus::Funded;
        job.bump = ctx.bumps.job;

        msg!(
            "Job {} funded: {} lamports for worker {}",
            job_id,
            amount,
            worker
        );
        Ok(())
    }

    pub fn release(ctx: Context<Release>) -> Result<()> {
        let job = &mut ctx.accounts.job;
        require!(job.status == JobStatus::Funded, EscrowError::NotFunded);
        let amount = job.amount;
        job.status = JobStatus::Released;
        job.settled_at = Clock::get()?.unix_timestamp;

        // Pay the worker out of the job account (the vault).
        let job_info = job.to_account_info();
        let worker_info = ctx.accounts.worker.to_account_info();
        **job_info.try_borrow_mut_lamports()? -= amount;
        **worker_info.try_borrow_mut_lamports()? += amount;

        msg!("Job {} released: {} lamports to the worker", job.job_id, amount);
        Ok(())
    }

    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        let clock = Clock::get()?;
        let job = &mut ctx.accounts.job;
        require!(job.status == JobStatus::Funded, EscrowError::NotFunded);
        require!(
            clock.unix_timestamp >= job.deadline,
            EscrowError::TooEarly
        );
        let amount = job.amount;
        job.status = JobStatus::Refunded;
        job.settled_at = clock.unix_timestamp;

        // Return the deposit to the client out of the job account.
        let job_info = job.to_account_info();
        let client_info = ctx.accounts.client.to_account_info();
        **job_info.try_borrow_mut_lamports()? -= amount;
        **client_info.try_borrow_mut_lamports()? += amount;

        msg!("Job {} refunded: {} lamports to the client", job.job_id, amount);
        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(job_id: u64)]
pub struct CreateJob<'info> {
    #[account(
        init,
        payer = client,
        space = 8 + Job::INIT_SPACE,
        seeds = [b"job", client.key().as_ref(), &job_id.to_le_bytes()],
        bump
    )]
    pub job: Account<'info, Job>,
    #[account(mut)]
    pub client: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Release<'info> {
    #[account(
        mut,
        has_one = client,
        has_one = worker,
        seeds = [b"job", client.key().as_ref(), &job.job_id.to_le_bytes()],
        bump = job.bump
    )]
    pub job: Account<'info, Job>,
    pub client: Signer<'info>,
    #[account(mut)]
    pub worker: SystemAccount<'info>,
}

#[derive(Accounts)]
pub struct Refund<'info> {
    #[account(
        mut,
        has_one = client,
        seeds = [b"job", client.key().as_ref(), &job.job_id.to_le_bytes()],
        bump = job.bump
    )]
    pub job: Account<'info, Job>,
    #[account(mut)]
    pub client: Signer<'info>,
}

#[account]
#[derive(InitSpace)]
pub struct Job {
    pub client: Pubkey,
    pub worker: Pubkey,
    pub job_id: u64,
    /// Deposit held in the job account, in lamports.
    pub amount: u64,
    /// Unix timestamp. The client can refund once this has passed.
    pub deadline: i64,
    pub created_at: i64,
    /// Unix timestamp of release or refund. Zero while funded.
    pub settled_at: i64,
    pub status: JobStatus,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum JobStatus {
    Funded,
    Released,
    Refunded,
}

#[error_code]
pub enum EscrowError {
    #[msg("Deposit amount must be greater than zero.")]
    ZeroAmount,
    #[msg("Deadline must be in the future.")]
    DeadlineInPast,
    #[msg("Job is not in the funded state.")]
    NotFunded,
    #[msg("The deadline has not passed yet, so a refund is not allowed.")]
    TooEarly,
}
