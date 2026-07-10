// ============================================
// Lending Circle - Type Definitions
// ============================================
// Future-ready types: fields marked with `// FUTURE:` will be populated
// by on-chain data once Base L2 + USDC integration goes live.

export type UserRole = "admin" | "member";
export type LoanStatus =
  | "pending"
  | "active"
  | "completed"
  | "rejected"
  | "defaulted";
export type ApprovalType = "voting" | "admin_only" | "auto";
export type VoteType = "approve" | "reject" | "abstain";
export type TransactionType =
  | "deposit"
  | "withdrawal"
  | "contribution"
  | "loan_disbursement"
  | "loan_repayment"
  | "interest"
  | "penalty"
  | "investment"
  | "investment_return"
  | "refund";

// ============================================
// Circle Contract Terms
// ============================================

/**
 * Circle contract type determines the lending & investment rules.
 * - standard: Basic contribution + lending circle
 * - fixed_term: Members commit for a fixed period with set payout order
 * - revolving: Ongoing circle with continuous contributions and lending
 * - investment: Focuses on growing the pool via DeFi yield before lending
 */
export type CircleContractType =
  | "standard"
  | "fixed_term"
  | "revolving"
  | "investment";

export interface CircleContractTerms {
  contract_type: CircleContractType;
  term_months: number; // Duration of the circle contract (0 = indefinite for revolving)
  contribution_frequency: "weekly" | "biweekly" | "monthly" | "one_time";
  min_members: number; // Minimum members required before circle activates
  allow_early_withdrawal: boolean; // Can members pull contributions before term ends?
  early_withdrawal_penalty: number; // Penalty % for early withdrawal
  investment_enabled: boolean; // Whether circle can invest idle funds
  max_investment_percent: number; // Max % of total_funds that can be invested (0-100)
  reserve_ratio: number; // Min % of total_funds kept liquid for loans (e.g. 20 = 20%)
  external_loans_enabled: boolean; // Whether circle allows loans to non-members
  max_external_loan_percent: number; // Max % of loanable funds available for external loans
  external_loan_premium: number; // Extra interest % charged on external loans (on top of base rate)
}

// ============================================
// Investment Vehicles & Positions
// ============================================

/**
 * Liquidity tiers determine how quickly invested funds can be withdrawn
 * and whether they count toward loanable funds.
 *
 * - instant: Aave/Compound supply — withdrawable any time → COUNTS as loanable
 * - short:  7-day staking or locked LP — 1 week to unlock
 * - medium: 30-day lock (e.g. Pendle fixed-yield)
 * - long:   90+ day lock / DAO vaults
 */
export type LiquidityTier = "instant" | "short" | "medium" | "long";

/**
 * Supported DeFi protocols / investment vehicles.
 * Each maps to a liquidity tier and expected yield.
 */
export type InvestmentVehicle =
  | "usdc_earn" // THE vehicle: USDC Earn (Aave V3 on Base) — instant liquidity
  | "usdc_boosted" // USDC Boosted (Morpho vault on Base) — higher rate, curator risk
  // Legacy vehicles below are kept for historical rows only; the UI no
  // longer offers them.
  | "aave_usdc" // Aave V3 USDC supply — instant liquidity
  | "aave_usdt" // Aave V3 USDT supply — instant liquidity
  | "compound_usdc" // Compound V3 USDC — instant liquidity
  | "morpho_usdc" // Morpho optimizer — instant liquidity
  | "lido_steth" // Lido stETH — short liquidity (queue)
  | "pendle_fixed" // Pendle fixed-yield PT — medium lock
  | "eigenlayer_restake" // EigenLayer restake — long lock
  | "treasury_bills" // On-chain T-bills (Ondo/Backed) — medium
  | "rwa_tokenized" // Tokenized RWA (real estate, commodities, etc.) — long lock
  | "custom"; // User-defined / other protocol

export type InvestmentStatus =
  | "active"
  | "withdrawing"
  | "completed"
  | "failed";

export interface Investment {
  id: string;
  circle_id: string;
  vehicle: InvestmentVehicle;
  liquidity_tier: LiquidityTier;
  amount_invested: number; // Original amount deposited
  current_value: number; // Current value including yield
  apy: number; // Expected annual percentage yield
  accrued_yield: number; // Total yield earned so far
  status: InvestmentStatus;
  invested_at: string;
  matures_at?: string; // For locked positions
  withdrawn_at?: string;
  tx_hash?: string;
  /** True when this position is REAL — supplied on-chain from the circle vault */
  onchain?: boolean;
  supply_tx_id?: string;
  withdraw_tx_id?: string;
}

/** A circle's on-chain treasury wallet (the "vault"). */
export interface CircleTreasury {
  id: string;
  circle_id: string;
  circle_wallet_id: string;
  address: string;
  created_at: string;
}

/**
 * Circle fund breakdown: how funds are allocated across
 * liquid reserves, investments, and outstanding loans.
 */
export interface CircleFundAllocation {
  total_funds: number; // All funds ever contributed minus withdrawals
  liquid_balance: number; // Cash sitting in circle (not invested, not lent)
  invested_total: number; // Total currently invested
  invested_instant: number; // Invested in instant-liquidity vehicles (Aave, Compound)
  invested_locked: number; // Invested in short/medium/long lock vehicles
  outstanding_loans: number; // Currently lent out in active loans
  loanable_funds: number; // = liquid_balance + invested_instant (available for loans)
  total_yield_earned: number; // Sum of all yield from investments
}

// ============================================
// Core Entities
// ============================================

export interface User {
  id: string;
  email: string;
  full_name: string;
  avatar_url?: string;
  created_at: string;
  // FUTURE: Privy embedded wallet address on Base
  wallet_address?: string;
}

export interface Wallet {
  id: string;
  user_id: string;
  balance: number; // Simulated USD balance (FUTURE: USDC balance on Base)
  total_deposited: number;
  total_withdrawn: number;
  created_at: string;
  // FUTURE: on-chain wallet address
  chain_address?: string;
}

export interface WalletTransaction {
  id: string;
  wallet_id: string;
  type: TransactionType;
  amount: number;
  description: string;
  reference_id?: string; // circle_id, loan_id, etc.
  created_at: string;
  // FUTURE: on-chain tx hash
  tx_hash?: string;
}

export interface Circle {
  id: string;
  name: string;
  description: string;
  total_funds: number;
  member_count: number;
  active_loans: number;
  min_contribution: number;
  max_loan_amount: number;
  interest_rate: number;
  late_penalty_rate: number;
  max_repayment_months: number;
  approval_type: ApprovalType;
  voting_threshold: number;
  /** Days after a due date before a payment counts as late */
  grace_days: number;
  created_by: string;
  created_at: string;
  /** active → maturing (term ended, waiting on loans) → completed (paid out) */
  status?: "active" | "maturing" | "completed";
  matured_at?: string;
  // Contract terms
  contract_terms: CircleContractTerms;
  // Investment tracking
  invested_total: number; // Total amount currently invested
  invested_instant: number; // Amount in instant-liquidity (Aave etc.) — counts as loanable
  invested_locked: number; // Amount in locked positions
  total_yield_earned: number; // Cumulative yield from all investments
  // FUTURE: smart contract address on Base
  contract_address?: string;
}

export interface CircleMember {
  id: string;
  circle_id: string;
  user_id: string;
  role: UserRole;
  total_contributed: number;
  joined_at: string;
  user?: User;
}

/** How money physically moved: through the in-app wallet, or cash
 *  handed over in the real world (ledgered only). */
export type PaymentMethod = "wallet" | "cash";

export interface Contribution {
  id: string;
  circle_id: string;
  member_id: string;
  amount: number;
  method: PaymentMethod;
  created_at: string;
  tx_hash?: string;
}

export type LoanPaymentFrequency = "weekly" | "biweekly" | "monthly";
export type LoanFeeType = "interest" | "flat";

export interface Loan {
  id: string;
  circle_id: string;
  borrower_id: string;
  amount: number;
  reason: string;
  status: LoanStatus;
  interest_rate: number;
  repayment_months: number;
  /** Payment per period (column name predates weekly/biweekly support) */
  monthly_payment: number;
  payments_made: number;
  total_payments: number;
  total_repaid: number;
  total_interest: number;
  next_payment_date?: string;
  approved_at?: string;
  created_at: string;
  // Per-loan terms
  payment_frequency: LoanPaymentFrequency;
  fee_type: LoanFeeType;
  flat_fee: number;
  /** 'cash' = disbursed outside the app (offline/recorded loan) */
  disbursement_method: PaymentMethod;
  borrower?: User;
  circle?: Circle;
  votes?: Vote[];
  tx_hash?: string;
}

export interface Vote {
  id: string;
  loan_id: string;
  voter_id: string;
  vote: VoteType;
  created_at: string;
  voter?: User;
}

export interface Payment {
  id: string;
  loan_id: string;
  amount: number;
  principal: number;
  interest: number;
  payment_number: number;
  method: PaymentMethod;
  /** pending = claimed by the borrower via the repay link, awaiting
   *  the lender's confirmation */
  status: "pending" | "confirmed";
  note?: string;
  paid_at: string;
  tx_hash?: string;
}

export interface Activity {
  id: string;
  circle_id: string;
  user_id: string;
  type:
    | "contribution"
    | "loan_request"
    | "loan_approved"
    | "loan_rejected"
    | "payment"
    | "member_joined"
    | "member_left"
    | "member_removed"
    | "member_promoted"
    | "member_demoted"
    | "vote_cast"
    | "deposit"
    | "withdrawal"
    | "circle_created"
    | "investment_made"
    | "investment_withdrawn"
    | "yield_earned"
    | "external_loan_invite"
    | "external_loan_request"
    | "external_loan_approved"
    | "external_loan_rejected"
    | "invitation_sent";
  description: string;
  amount?: number;
  created_at: string;
  user?: User;
}

// ============================================
// Dashboard Aggregates
// ============================================

export interface DashboardStats {
  myCircles: number;
  totalMembers: number;
  totalContributions: number;
  activeLoans: number;
  activeLoanAmount: number;
  pendingApprovals: number;
  walletBalance: number;
  totalInvested: number;
  totalYieldEarned: number;
}

export interface PendingApproval {
  loan: Loan;
  circleName: string;
  votes: number;
  totalVoters: number;
  approveCount: number;
  rejectCount: number;
  hasVoted: boolean;
  myVote?: VoteType;
}

// ============================================
// Reports
// ============================================

export interface ContributionTrend {
  month: string;
  amount: number;
}

export interface LoanStatusDistribution {
  status: string;
  count: number;
  color: string;
}

export interface CirclePerformance {
  circle: Circle;
  utilization: number;
  completedLoans: number;
}

// ============================================
// Create / Action Payloads
// ============================================

export interface CreateCirclePayload {
  name: string;
  description: string;
  min_contribution: number;
  max_loan_amount: number;
  interest_rate: number;
  late_penalty_rate: number;
  max_repayment_months: number;
  approval_type: ApprovalType;
  voting_threshold: number;
  contract_terms: CircleContractTerms;
}

export interface RequestLoanPayload {
  circle_id: string;
  amount: number;
  reason: string;
  /** Number of payments (name predates weekly/biweekly frequencies) */
  repayment_months: number;
  // Per-loan terms — all optional, defaulting to circle-rate monthly interest
  payment_frequency?: LoanPaymentFrequency;
  fee_type?: LoanFeeType;
  /** Annual rate % when fee_type='interest'; defaults to the circle rate */
  interest_rate?: number;
  /** Dollar fee when fee_type='flat' */
  flat_fee?: number;
}

export interface ContributePayload {
  circle_id: string;
  amount: number;
}

export interface InvestPayload {
  circle_id: string;
  vehicle: InvestmentVehicle;
  amount: number;
  apy?: number; // live market rate at deposit time; falls back to the vehicle's expected_apy
}

export interface WithdrawInvestmentPayload {
  circle_id: string;
  investment_id: string;
}

// ============================================
// External Loan Invites
// ============================================

export type ExternalLoanStatus =
  | "pending_invite"
  | "pending_application"
  | "pending_approval"
  | "approved"
  | "active"
  | "completed"
  | "rejected"
  | "expired";

/**
 * An invite link that a circle member can generate and send to an
 * external (non-member) party so they can request a loan from the circle.
 */
export interface ExternalLoanInvite {
  id: string;
  circle_id: string;
  invited_by: string; // User ID of the circle member who created the invite
  invite_code: string; // Unique short code for the invite link
  borrower_name?: string; // Name of the external borrower (set when they apply)
  borrower_email?: string; // Email of the external borrower
  borrower_phone?: string; // Phone of the external borrower
  max_amount: number; // Maximum loan amount this invite is good for
  proposed_amount?: number; // Amount the borrower actually requests
  reason?: string; // Why they need the loan
  repayment_months?: number; // Requested repayment period
  interest_rate: number; // Base rate + external premium
  status: ExternalLoanStatus;
  loan_id?: string; // Once approved, links to the actual Loan
  created_at: string;
  expires_at: string; // Invite expires after this date
  applied_at?: string; // When the external party submitted the application
  reviewed_at?: string; // When the circle voted / admin decided
  invited_by_user?: User;
}

export interface CreateExternalInvitePayload {
  circle_id: string;
  max_amount: number;
  borrower_name?: string;
  borrower_email?: string;
}

export interface SubmitExternalApplicationPayload {
  invite_id: string;
  borrower_name: string;
  borrower_email: string;
  borrower_phone?: string;
  proposed_amount: number;
  reason: string;
  repayment_months: number;
}

// ============================================
// Settings Proposals (Circle Edit Voting)
// ============================================

export type SettingsProposalStatus = "pending" | "approved" | "rejected";

/**
 * A proposal to change circle settings, created by an admin.
 * If the circle approval_type is 'voting', members vote on the change.
 * If approval_type is 'admin_only', the admin can apply changes directly.
 */
export interface SettingsProposal {
  id: string;
  circle_id: string;
  proposed_by: string;
  proposed_changes: Record<string, any>; // { field: newValue } pairs
  status: SettingsProposalStatus;
  created_at: string;
  resolved_at?: string;
  proposer?: User;
}

export interface SettingsProposalVote {
  id: string;
  proposal_id: string;
  voter_id: string;
  vote: VoteType;
  created_at: string;
  voter?: User;
}

// ============================================
// Circle Member Invitations
// ============================================

export type InvitationStatus =
  | "pending"
  | "accepted"
  | "declined"
  | "expired"
  | "cancelled";

export interface CircleInvitation {
  id: string;
  circle_id: string;
  invited_by: string;
  invitee_email: string;
  invite_code: string;
  role: UserRole;
  status: InvitationStatus;
  message?: string;
  created_at: string;
  expires_at: string;
  responded_at?: string;
  inviter?: User;
  circle?: Circle;
}

export interface CreateInvitationPayload {
  circle_id: string;
  invitee_email: string;
  role?: UserRole;
  message?: string;
}

// ============================================
// Circle Messaging
// ============================================

export interface CircleMessage {
  id: string;
  circle_id: string;
  sender_id: string;
  content: string;
  created_at: string;
  updated_at?: string;
  sender?: User;
}

// ============================================
// Bot Economy — Arena Types
// ============================================

export type BotPersonality =
  | "saver"
  | "borrower"
  | "skeptic"
  | "whale"
  | "social"
  | "ghost"
  | "grinder"
  | "gambler"
  | "leader"
  | "newcomer"
  | "one_timer"
  | "deadbeat"
  | "slow_payer"
  | "outsider";

export type BotStatus =
  | "active"
  | "dormant"
  | "churned"
  | "defaulted"
  | "recycled"
  | "retired";

export type BotLifecycle = "ongoing" | "one-shot" | "external";

export type BotLifecycleState =
  | "idle"
  | "joining"
  | "contributing"
  | "borrowing"
  | "repaying"
  | "complete"
  | "defaulted"
  | "dormant"
  | "apply_external";

export type ContributionStyle =
  | "regular"
  | "irregular"
  | "burst"
  | "minimal"
  | "none";

export type LoanAppetite = "none" | "low" | "moderate" | "high" | "maximum";

export type VoteBias = "approve" | "reject" | "neutral" | "random";

export type ChatFrequency = "none" | "low" | "moderate" | "high";

export type ChurnType =
  | "never"
  | "low"
  | "medium"
  | "high"
  | "fast"
  | "guaranteed"
  | "variable";

export type BotRunStatus = "running" | "paused" | "stopped";

export type ArenaRole = "spectator" | "commander" | "overlord";

export interface ChurnProfile {
  type: ChurnType;
  check_interval: number;
  base_probability: number;
  triggers: string[];
  trigger_boost: number;
  min_cycles_before_churn: number;
  graduate_to?: BotPersonality;
}

export interface BotProfile {
  id: string;
  user_id: string;
  personality: BotPersonality;
  display_name: string;
  strategy?: string;
  risk_tolerance: number;
  contribution_style: ContributionStyle;
  loan_appetite: LoanAppetite;
  vote_bias: VoteBias;
  chat_frequency: ChatFrequency;
  status: BotStatus;
  lifecycle: BotLifecycle;
  lifecycle_state: BotLifecycleState;
  generation: number;
  cycles_active: number;
  recycled_at?: string;
  recycle_cooldown_until?: string;
  previous_personality?: string;
  churn_trigger?: string;
  created_at: string;
}

export interface BotRun {
  id: string;
  started_at: string;
  ended_at?: string;
  cycle_count: number;
  speed_multiplier: number;
  status: BotRunStatus;
  started_by?: string;
  config: Record<string, unknown>;
}

export type BotActionType =
  | "deposit"
  | "contribute"
  | "loan_request"
  | "vote"
  | "payment"
  | "chat"
  | "join_circle"
  | "leave_circle"
  | "create_circle"
  | "external_invite"
  | "external_apply"
  | "external_vote"
  | "external_approve"
  | "external_payment"
  | "propose_settings"
  | "vote_settings"
  | "invite_member"
  | "churn"
  | "recycle"
  | "spawn"
  | "graduate"
  | "dormant_enter"
  | "dormant_wake";

export interface BotEvent {
  id: string;
  bot_run_id: string;
  bot_id: string;
  cycle_number: number;
  action_type: BotActionType;
  action_detail: Record<string, unknown>;
  amount?: number;
  circle_id?: string;
  success: boolean;
  error_message?: string;
  duration_ms?: number;
  created_at: string;
}

export interface EconomySnapshot {
  id: string;
  bot_run_id?: string;
  cycle_number: number;
  snapshot_at: string;
  total_registered: number;
  active_bots: number;
  churned_bots: number;
  recycled_bots: number;
  total_circulation: number;
  total_in_circles: number;
  total_in_wallets: number;
  total_loaned_out: number;
  total_invested: number;
  active_circles: number;
  active_loans: number;
  default_count: number;
  default_rate: number;
  avg_contribution: number;
  churn_rate: number;
  new_signups: number;
}

export interface ArenaAdmin {
  id: string;
  user_id: string;
  role: ArenaRole;
  assigned_bots: string[];
  active_strategy?: string;
  created_at: string;
}

// ============================================
// Arena Dashboard — RPC Response Types
// ============================================

export interface EconomyMetrics {
  active_bots: number;
  active_loans: number;
  churned_bots: number;
  default_rate: number;
  default_count: number;
  recycled_bots: number;
  active_circles: number;
  total_invested: number;
  avg_contribution: number;
  total_in_circles: number;
  total_in_wallets: number;
  total_loaned_out: number;
  total_registered: number;
}

export interface CircleHealth {
  circle_id: string;
  circle_name: string;
  member_count: number;
  total_funds: number;
  invested_total: number;
  total_yield_earned: number;
  total_contributions: number;
  avg_contribution: number;
  total_contributed: number;
  last_contribution_at: string | null;
  total_loans: number;
  active_loans: number;
  defaulted_loans: number;
  total_loaned: number;
  total_repaid: number;
  default_rate: number;
  loan_utilisation: number;
  activity_score: number;
  health_score: number;
}

export interface MoneyFlowNode {
  count: number;
  total: number;
}

export interface MoneyFlow {
  time_range_hours: number;
  since: string;
  deposits: MoneyFlowNode;
  contributions: MoneyFlowNode;
  loan_disbursements: MoneyFlowNode;
  loan_repayments: MoneyFlowNode;
  withdrawals: MoneyFlowNode;
  investments: MoneyFlowNode;
  yield_earned: MoneyFlowNode;
  net_summary: {
    total_inflows: number;
    total_outflows: number;
    net_flow: number;
  };
}

export interface RetentionFunnel {
  total_registered: number;
  joined_circle: number;
  made_contribution: number;
  requested_loan: number;
  active: number;
  churned: number;
  recycled: number;
}

export interface ArchetypeChurn {
  archetype: string;
  total: number;
  active: number;
  churned: number;
  churn_rate: number;
}

export interface CircleRetention {
  circle_id: string;
  circle_name: string;
  member_count: number;
  active_members: number;
  churned_members: number;
  retention_rate: number;
}

export interface ArchetypeActivity {
  archetype: string;
  bot_count: number;
  avg_total_contributed: number;
  avg_loan_amount: number | null;
  total_loans: number;
}

export interface RetentionAnalytics {
  funnel: RetentionFunnel;
  churn_by_archetype: ArchetypeChurn[];
  circle_retention: CircleRetention[];
  archetype_activity: ArchetypeActivity[];
}

export interface ArenaState {
  metrics: EconomyMetrics | null;
  snapshots: EconomySnapshot[];
  circleHealths: CircleHealth[];
  moneyFlow: MoneyFlow | null;
  retention: RetentionAnalytics | null;
  currentRun: BotRun | null;
  recentEvents: BotEvent[];
  loading: boolean;
  error: string | null;
}

// ============================================
// FUTURE: On-Chain / Stablecoin Types
// ============================================

export interface OnChainConfig {
  network: "base" | "base-sepolia" | "polygon" | "local";
  rpcUrl: string;
  usdcAddress: string;
  lendingCircleFactoryAddress: string;
  paymasterUrl?: string; // Alchemy paymaster for gasless txs
}

export interface OnRampProvider {
  name: "stripe" | "coinbase" | "moonpay" | "transak";
  enabled: boolean;
}

// ============================================
// Financial Planner (Rocket Money-style)
// ============================================

export type ExternalAccountProvider =
  | "manual"
  | "simulated"
  | "plaid"
  | "simplefin"
  | "teller";

export type ExternalAccountType =
  | "checking"
  | "savings"
  | "credit"
  | "investment"
  | "loan";

export interface ExternalAccount {
  id: string;
  user_id: string;
  provider: ExternalAccountProvider;
  institution: string;
  name: string;
  type: ExternalAccountType;
  balance: number; // credit/loan accounts store amount OWED as positive
  currency: string;
  last_synced_at?: string;
  created_at: string;
}

export type SpendingCategory =
  | "income"
  | "housing"
  | "utilities"
  | "groceries"
  | "dining"
  | "transport"
  | "entertainment"
  | "subscriptions"
  | "health"
  | "shopping"
  | "pets"
  | "cannabis"
  | "circles" // anke contributions / repayments
  | "transfers"
  | "other";

export interface ExternalTransaction {
  id: string;
  account_id: string;
  user_id: string;
  amount: number; // positive = inflow, negative = outflow
  description: string;
  category: SpendingCategory;
  is_recurring: boolean;
  txn_date: string; // YYYY-MM-DD
  created_at: string;
}

export interface Budget {
  id: string;
  user_id: string;
  category: SpendingCategory;
  monthly_limit: number;
  created_at: string;
  updated_at: string;
}

export interface SavingsGoal {
  id: string;
  user_id: string;
  name: string;
  target_amount: number;
  saved_amount: number;
  target_date?: string;
  icon: string;
  created_at: string;
  updated_at: string;
}

/** Computed net worth breakdown (not stored). */
export interface NetWorthBreakdown {
  assets: {
    wallet: number; // anke wallet balance
    circleEquity: number; // total contributed across circles
    externalCash: number; // checking + savings
    externalInvestments: number;
  };
  liabilities: {
    ankeLoanDebt: number; // remaining owed on active anke loans
    externalCredit: number; // credit card balances
    externalLoans: number; // external loan balances
  };
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
}

/** One upcoming recurring obligation (computed). */
export interface RecurringItem {
  id: string;
  source: "anke_loan" | "anke_contribution" | "external";
  label: string;
  sublabel: string;
  amount: number; // positive number, an outflow
  category: SpendingCategory;
  dueDate?: string; // ISO date when known
  daysUntilDue?: number;
  frequency: "weekly" | "biweekly" | "monthly";
}

/** Monthly cash-flow summary (computed). */
export interface CashFlowSummary {
  monthKey: string; // e.g. "2026-07"
  monthLabel: string; // e.g. "Jul 2026"
  totalIn: number;
  totalOut: number;
  byCategory: { category: SpendingCategory; spent: number }[];
}
