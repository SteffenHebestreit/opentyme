/**
 * @fileoverview Booking customer payments against invoices: how a payment is
 * split over its invoices and how the invoices' statuses follow.
 *
 * Shared by the payments API and by addons (`context.finance` — e.g. the
 * banking addon records a payment from a bank transaction), so a payment is
 * booked the same way wherever it comes from.
 *
 * @module services/financial/payment-recording
 */

import type { PoolClient } from 'pg';
import { getDbClient } from '../../utils/database';
import { isUuid } from '../ownership.service';

type Queryable = Pick<PoolClient, 'query'>;

/**
 * Splits a payment's amount over its invoices and (re)writes its payment_invoices rows.
 *
 * A payment fills each invoice up to what is still open on it (oldest invoice first, counting
 * every other payment), so a partial payment leaves the invoice partially paid. Whatever is left
 * over — an overpayment, or a refund, which has nothing "open" to fill — goes to the last invoice,
 * so the rows always add up to the payment amount. Amounts are split in cents.
 */
export async function allocatePaymentToInvoices(
  db: Queryable,
  paymentId: string,
  amount: number,
  paymentType: string,
  invoiceIds: string[],
  userId: string
): Promise<void> {
  await db.query('DELETE FROM payment_invoices WHERE payment_id = $1', [paymentId]);
  if (invoiceIds.length === 0) return;

  // Paid on each invoice by all OTHER payments — same rule as refreshInvoiceStatus
  const { rows } = await db.query(
    `SELECT i.id, i.total_amount,
            COALESCE((
              SELECT SUM(CASE WHEN p.payment_type = 'payment' THEN COALESCE(pi.amount, p.amount)
                              ELSE -COALESCE(pi.amount, p.amount) END)
              FROM payments p
              LEFT JOIN payment_invoices pi ON pi.payment_id = p.id AND pi.invoice_id = i.id
              WHERE p.id <> $3::uuid
                AND (pi.invoice_id = i.id
                     OR (p.invoice_id = i.id AND NOT EXISTS (SELECT 1 FROM payment_invoices x WHERE x.payment_id = p.id)))
            ), 0) AS paid_by_others
     FROM invoices i
     WHERE i.id = ANY($1::uuid[]) AND i.user_id = $2
     ORDER BY i.issue_date, i.invoice_number`,
    [invoiceIds, userId, paymentId]
  );
  if (rows.length === 0) return;

  let remaining = Math.round(amount * 100);
  const shares = rows.map((row: any) => {
    const open = Math.max(0, Math.round((Number(row.total_amount) - Number(row.paid_by_others)) * 100));
    const cents = paymentType === 'payment' ? Math.min(remaining, open) : 0;
    remaining -= cents;
    return { invoiceId: row.id as string, cents };
  });
  shares[shares.length - 1].cents += remaining;

  for (const share of shares) {
    await db.query(
      'INSERT INTO payment_invoices (payment_id, invoice_id, amount) VALUES ($1, $2, $3)',
      [paymentId, share.invoiceId, share.cents / 100]
    );
  }
}

/**
 * Sets an invoice's status from what has been paid on it: paid, partially paid, overdue or sent.
 *
 * Owner-scoped: only an invoice of `userId` is ever re-statused, so a payment can never flip
 * another tenant's invoice to paid/overdue. A cancelled invoice stays cancelled whatever is
 * linked to it.
 */
export async function refreshInvoiceStatus(invoiceId: string, userId: string, db: Queryable = getDbClient()): Promise<void> {
  // Use the amount from the junction table if there is one, otherwise the payment amount
  const totalPaidResult = await db.query(
    `SELECT COALESCE(SUM(
       CASE
         WHEN p.payment_type = 'payment' THEN COALESCE(pi.amount, p.amount)
         ELSE -COALESCE(pi.amount, p.amount)
       END
     ), 0) as total_paid
     FROM payments p
     LEFT JOIN payment_invoices pi ON p.id = pi.payment_id AND pi.invoice_id = $1
     WHERE
       -- Payment is linked via junction table to this invoice
       pi.invoice_id = $1
       -- OR payment uses legacy invoice_id AND has NO junction table entries
       OR (p.invoice_id = $1 AND NOT EXISTS (SELECT 1 FROM payment_invoices WHERE payment_id = p.id))`,
    [invoiceId]
  );
  const totalPaid = Number(totalPaidResult.rows[0].total_paid);

  const invoiceDetailsResult = await db.query(
    `SELECT id, total_amount, due_date FROM invoices WHERE id = $1 AND user_id = $2`,
    [invoiceId, userId]
  );
  if (invoiceDetailsResult.rows.length === 0) return;

  const invoiceTotal = Number(invoiceDetailsResult.rows[0].total_amount);
  const dueDate = new Date(invoiceDetailsResult.rows[0].due_date);
  const today = new Date();

  let newStatus: string;
  if (totalPaid >= invoiceTotal && totalPaid > 0) {
    newStatus = 'paid';
  } else if (totalPaid > 0 && totalPaid < invoiceTotal) {
    newStatus = 'partially_paid';
  } else if (today > dueDate && totalPaid < invoiceTotal) {
    newStatus = 'overdue';
  } else {
    newStatus = 'sent';
  }

  await db.query(
    `UPDATE invoices SET status = $1 WHERE id = $2 AND user_id = $3 AND status <> 'cancelled'`,
    [newStatus, invoiceId, userId]
  );
}

/** A customer payment to record against one or more invoices of the same client. */
export interface RecordPaymentInput {
  /** The invoices it pays, all of one client; the amount fills them oldest first. */
  invoiceIds: string[];
  /** Positive, in the invoices' currency. */
  amount: number;
  /** YYYY-MM-DD */
  paymentDate: string;
  /** Default 'bank_transfer'. */
  paymentMethod?: string;
  transactionId?: string | null;
  notes?: string | null;
}

export interface RecordedPayment {
  id: string;
  client_id: string;
  project_id: string | null;
  invoice_id: string;
  invoice_ids: string[];
  amount: string;
  payment_date: string;
  payment_method: string;
  transaction_id: string | null;
  notes: string | null;
}

export type PaymentRecordingErrorCode = 'invalid_amount' | 'invalid_date' | 'no_invoices' | 'invoices_not_found' | 'several_clients';

export class PaymentRecordingError extends Error {
  constructor(public readonly code: PaymentRecordingErrorCode, message: string) {
    super(message);
    this.name = 'PaymentRecordingError';
  }
}

/**
 * Records a customer payment ('payment' type) for the given invoices: inserts it, splits it over
 * the invoices and re-statuses them.
 *
 * Runs in its own transaction, or in the caller's when `db` is a client inside one — so a caller
 * can store something of its own (e.g. a link to a bank transaction) atomically with it.
 *
 * @throws {PaymentRecordingError} for input it cannot book; nothing is written then
 */
export async function recordPayment(userId: string, input: RecordPaymentInput, db?: PoolClient): Promise<RecordedPayment> {
  const invoiceIds = [...new Set(input.invoiceIds ?? [])];
  const amount = Number(input.amount);
  if (!(amount > 0) || Math.round(amount * 100) / 100 !== amount) {
    throw new PaymentRecordingError('invalid_amount', 'The amount must be positive, with at most two decimals.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paymentDate ?? '') || Number.isNaN(Date.parse(input.paymentDate))) {
    throw new PaymentRecordingError('invalid_date', 'The payment date must be YYYY-MM-DD.');
  }
  if (invoiceIds.length === 0) throw new PaymentRecordingError('no_invoices', 'A payment needs at least one invoice.');
  if (!invoiceIds.every(isUuid)) throw new PaymentRecordingError('invoices_not_found', 'Invoice(s) not found.');

  const run = async (client: Queryable): Promise<RecordedPayment> => {
    const invoices = (await client.query(
      `SELECT id, client_id, project_id FROM invoices WHERE id = ANY($1::uuid[]) AND user_id = $2`,
      [invoiceIds, userId]
    )).rows;
    if (invoices.length !== invoiceIds.length) throw new PaymentRecordingError('invoices_not_found', 'Invoice(s) not found.');
    if (new Set(invoices.map((invoice: any) => invoice.client_id)).size !== 1) {
      throw new PaymentRecordingError('several_clients', 'All invoices of one payment must belong to the same client.');
    }
    const first = invoices.find((invoice: any) => invoice.id === invoiceIds[0]);

    const payment = (await client.query(
      `INSERT INTO payments (user_id, client_id, invoice_id, project_id, amount, payment_type, payment_method,
                             transaction_id, payment_date, notes)
       VALUES ($1, $2, $3, $4, $5, 'payment', $6, $7, $8, $9)
       RETURNING id, client_id, project_id, invoice_id, amount, payment_date::text AS payment_date,
                 payment_method, transaction_id, notes`,
      [
        userId,
        first.client_id,
        first.id,
        first.project_id ?? null,
        amount,
        input.paymentMethod || 'bank_transfer',
        input.transactionId || null,
        input.paymentDate,
        input.notes || null,
      ]
    )).rows[0];

    await allocatePaymentToInvoices(client, payment.id, amount, 'payment', invoiceIds, userId);
    for (const invoiceId of invoiceIds) {
      await refreshInvoiceStatus(invoiceId, userId, client);
    }
    return { ...payment, invoice_ids: invoiceIds };
  };

  if (db) return run(db);

  // A real transaction needs ONE connection
  const client = await getDbClient().connect();
  try {
    await client.query('BEGIN');
    const payment = await run(client);
    await client.query('COMMIT');
    return payment;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
