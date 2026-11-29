// FABRICATED Teller-shaped fixtures (field names from teller.io/docs, values made up).
export const ACCOUNTS = [
  {
    id: "acc_fake001",
    enrollment_id: "enr_fake001",
    institution: { id: "chase", name: "Chase" },
    name: "Freedom Unlimited",
    type: "credit",
    subtype: "credit_card",
    currency: "USD",
    last_four: "4242",
    status: "open",
    links: { self: "https://api.teller.io/accounts/acc_fake001", transactions: "https://api.teller.io/accounts/acc_fake001/transactions" },
  },
  {
    id: "acc_fake002",
    enrollment_id: "enr_fake001",
    institution: { id: "chase", name: "Chase" },
    name: "Total Checking",
    type: "depository",
    subtype: "checking",
    currency: "USD",
    last_four: "0099",
    status: "open",
  },
  { id: "acc_fake003", enrollment_id: "enr_fake001", institution: { id: "chase", name: "Chase" }, name: "Old Savings", type: "depository", subtype: "savings", currency: "USD", last_four: "1111", status: "closed" },
];

const txn = (id: string, account: string, amount: string, date: string, description: string, extra: Record<string, unknown> = {}) => ({
  id,
  account_id: account,
  amount,
  date,
  description,
  status: "posted",
  type: "card_payment",
  running_balance: null,
  links: { self: `https://api.teller.io/accounts/${account}/transactions/${id}`, account: `https://api.teller.io/accounts/${account}` },
  details: { processing_status: "complete", category: "dining", counterparty: { name: null, type: null } },
  ...extra,
});

export const CARD_TXNS = [
  txn("txn_fake101", "acc_fake001", "-86.46", "2026-11-20", "STARBUCKS STORE 01234", { details: { processing_status: "complete", category: "dining", counterparty: { name: "Starbucks", type: "organization" } } }),
  txn("txn_fake102", "acc_fake001", "-42.47", "2026-11-21", "AMZN Mktp US*2K3AB", { details: { processing_status: "complete", category: "shopping", counterparty: { name: "Amazon", type: "organization" } } }),
  txn("txn_fake103", "acc_fake001", "250.00", "2026-11-22", "PAYMENT THANK YOU", { type: "payment", details: { processing_status: "complete", category: null, counterparty: null } }),
  txn("txn_fake104", "acc_fake001", "-12.00", "2026-11-27", "UBER *TRIP", { status: "pending", details: { processing_status: "pending", category: "transport", counterparty: { name: "Uber", type: "organization" } } }),
];

export const CHECKING_TXNS = [txn("txn_fake201", "acc_fake002", "2500.00", "2026-11-10", "ACME CORP PAYROLL", { type: "ach", details: { processing_status: "complete", category: "income", counterparty: { name: "Acme Corp", type: "organization" } } })];

export const CONNECT_SUCCESS = {
  accessToken: "test_token_fakefakefake123",
  user: { id: "usr_fake001" },
  enrollment: { id: "enr_fake001", institution: { name: "Chase" } },
  signatures: [] as string[],
};

export const WEBHOOK_TXNS = { id: "wh_fake001", payload: { enrollment_id: "enr_fake001", transactions: [] }, timestamp: "2026-11-28T03:49:29Z", type: "transactions.processed" };
export const WEBHOOK_DISCONNECTED = { id: "wh_fake002", payload: { enrollment_id: "enr_fake001", reason: "disconnected.credentials_invalid" }, timestamp: "2026-11-28T03:50:00Z", type: "enrollment.disconnected" };
