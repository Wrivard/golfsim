import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { pool } from "./db";
import { activeCalendarSource } from "./calendar-source";
import { logger } from "./lib/logger";
import { seriesId } from "./series-deletion";
import type { Request, Response } from "express";

export type AuditOrigin = "public" | "staff" | "league" | "calendar" | "system";
export type AuditAction = "pending" | "created" | "updated" | "deleted" | "imported" | "compensated" | "failed";
type AuditContext = { origin: AuditOrigin; actorId: string | null; correlationId: string; reason?: string; intent?: "create" | "update" | "delete" };
const context = new AsyncLocalStorage<AuditContext>();
export const historyEnabled = () => process.env.BOOKING_HISTORY_ENABLED === "true";

/** Deliberately exclude contact details, notes, tokens and request bodies. */
export function auditSnapshot(booking: any) {
  if (!booking) return null;
  const date = booking.date instanceof Date ? booking.date.toISOString().slice(0, 10)
    : typeof booking.date === "string" ? booking.date.slice(0, 10) : null;
  return {
    date, time: typeof booking.time === "string" ? booking.time.slice(0, 5) : null,
    duration: typeof booking.duration === "string" ? booking.duration.slice(0, 20) : null,
    bayType: typeof booking.bayType === "string" ? booking.bayType.slice(0, 20) : null,
    players: Number.isInteger(booking.players) ? booking.players : null,
  };
}

export function withAuditOrigin<T>(origin: AuditOrigin, action: () => Promise<T>, reason?: string): Promise<T> {
  const previous = context.getStore();
  return context.run({
    origin, actorId: origin === "calendar" ? null : previous?.actorId ?? null,
    correlationId: previous?.correlationId ?? randomUUID(), reason, intent: previous?.intent,
  }, action);
}

/** Must be called using the SAME transaction as the booking write. Failure rolls it back. */
export async function writeBookingAudit(tx: { execute: (query: any) => Promise<any> },
  action: AuditAction, before: any, after: any) {
  if (!historyEnabled()) return;
  const meta: AuditContext = context.getStore() ?? { origin: "system", actorId: null, correlationId: randomUUID() };
  const source = await activeCalendarSource();
  const beforeData = auditSnapshot(before), afterData = auditSnapshot(after);
  const privateFieldsChanged = before && after && ["name", "email", "phone", "notes"].some(key => before[key] !== after[key]);
  const reason = meta.reason ?? (privateFieldsChanged ? "Coordonnées ou notes modifiées ; valeurs non conservées dans l’historique." : null);
  const recordedAction = action === "deleted" && meta.intent === "create" && !before?.calendarEventId ? "compensated"
    : action === "created" && meta.origin === "calendar" ? "imported" : action;
  const origin = meta.origin === "staff" && seriesId(before?.notes ?? after?.notes) ? "league" : meta.origin;
  await tx.execute(sql`INSERT INTO gsim_booking_history
    (id,booking_id,source_key,action,origin,actor_id,actor_label,correlation_id,before_snapshot,after_snapshot,reason,google_event_id)
    VALUES (${randomUUID()},${after?.id ?? before?.id ?? null},${source},${recordedAction},${origin},
    ${meta.actorId},(SELECT username FROM admin_users WHERE id=${meta.actorId}),${meta.correlationId},
    ${JSON.stringify(beforeData)}::jsonb,${JSON.stringify(afterData)}::jsonb,${reason},
    ${after?.calendarEventId ?? before?.calendarEventId ?? null})`);
}

/** Failed requests are separate from committed mutation events; never claim they succeeded. */
export async function recordAuditFailure(bookingId: string | null, reason: string, after?: unknown) {
  if (!historyEnabled()) return;
  const meta = context.getStore() ?? { origin: "system", actorId: null, correlationId: randomUUID() };
  try {
    const source = await activeCalendarSource();
    const known = bookingId ? await pool.query(`SELECT b.date,b.time,b.duration,b.bay_type AS "bayType",b.players
      FROM bookings b JOIN gsim_booking_sources s ON s.booking_id=b.id
      WHERE b.id=$1 AND s.source_key=$2 LIMIT 1`, [bookingId, source]) : null;
    await pool.query(`INSERT INTO gsim_booking_history
      (id,booking_id,source_key,action,origin,actor_id,actor_label,correlation_id,after_snapshot,reason,before_snapshot)
      VALUES($1,$2,$3,'failed',$4,$5,(SELECT username FROM admin_users WHERE id=$5),$6,$7::jsonb,$8,$9::jsonb)`,
    [randomUUID(), bookingId, source, meta.origin, meta.actorId,
      meta.correlationId, JSON.stringify(auditSnapshot(after)), reason.slice(0, 120),
      JSON.stringify(auditSnapshot(known?.rows[0]))]);
  } catch { logger.warn("A failed booking attempt could not be recorded in booking history."); }
}

export async function withBookingAuditRequest<T>(req: Request, res: Response, action: () => Promise<T>) {
  const isMutation = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) &&
    (/^\/api\/admin\/bookings(?:\/[^/]+)?$/.test(req.path)
      || /^\/api\/admin\/booking-series\/[^/]+$/.test(req.path) || req.path === "/api/book");
  if (!isMutation) return action();
  const origin: AuditOrigin = req.path === "/api/book" ? "public"
    : req.body?.seriesId || req.path.includes("/booking-series/") ? "league" : "staff";
  const label = req.method === "POST" ? "Création" : req.method === "DELETE" ? "Suppression" : "Modification";
  return context.run({ origin, actorId: req.session?.adminId ?? null, correlationId: randomUUID(),
    intent: req.method === "POST" ? "create" : req.method === "DELETE" ? "delete" : "update" }, async () => {
    let threw = false;
    try { return await action(); }
    catch (error) {
      threw = true;
      await recordAuditFailure(null, `${label} interrompue avant réponse`, req.body);
      throw error;
    }
    finally {
      if (!threw && res.statusCode >= 400) {
        const id = /^\/api\/admin\/bookings\/([^/]+)$/.exec(req.path)?.[1] ?? null;
        await recordAuditFailure(id, `${label} refusée (HTTP ${res.statusCode})`, req.body);
      }
    }
  });
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(+d) && d.toISOString().slice(0, 10) === s;
});
export const historyQuery = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  action: z.enum(["all", "pending", "created", "updated", "deleted", "imported", "compensated", "failed"]).default("all"),
  from: day.optional(), to: day.optional(), bookingDate: day.optional(),
  bookingId: z.string().trim().min(1).max(100).optional(),
}).refine(v => !v.from || !v.to || v.from <= v.to);

export async function listBookingHistory(query: z.infer<typeof historyQuery>) {
  if (!historyEnabled()) return { ok: true, enabled: false, events: [], page: query.page, pageSize: 25, total: 0, totalPages: 0 };
  const conditions: string[] = [], values: unknown[] = [];
  const add = (text: string, value: unknown) => {
    values.push(value); conditions.push(text.replaceAll("?", `$${values.length}`));
  };
  if (query.action !== "all") add("action=?", query.action);
  if (query.from) add("occurred_at >= (?::date::timestamp AT TIME ZONE 'America/Toronto')", query.from);
  if (query.to) add("occurred_at < ((?::date+1)::timestamp AT TIME ZONE 'America/Toronto')", query.to);
  if (query.bookingDate) add("(after_snapshot->>'date'=? OR before_snapshot->>'date'=?)", query.bookingDate);
  if (query.bookingId) add("strpos(lower(coalesce(booking_id,'')),lower(?))>0", query.bookingId);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  // One statement gives count and page the same snapshot, including an empty last page.
  const result = await pool.query(`WITH filtered AS (SELECT * FROM gsim_booking_history ${where}),
    page AS (SELECT * FROM filtered ORDER BY occurred_at DESC,id DESC LIMIT 25 OFFSET $${values.length + 1})
    SELECT (SELECT count(*)::int FROM filtered) AS total,
      coalesce(jsonb_agg(to_jsonb(page) ORDER BY page.occurred_at DESC,page.id DESC)
        FILTER (WHERE page.id IS NOT NULL),'[]'::jsonb) AS events FROM page`, [...values, (query.page - 1) * 25]);
  const row = result.rows[0];
  return { ok: true, enabled: true, page: query.page, pageSize: 25, total: row.total,
    totalPages: Math.ceil(row.total / 25), events: row.events.map((e: any) => ({
      id: e.id, bookingId: e.booking_id, occurredAt: e.occurred_at, action: e.action, origin: e.origin,
      actorId: e.actor_id, actorLabel: e.actor_label, correlationId: e.correlation_id,
      sourceRef: createHash("sha256").update(e.source_key).digest("hex").slice(0, 12),
      googleEventId: e.google_event_id,
      before: e.before_snapshot, after: e.after_snapshot, reason: e.reason,
    })),
  };
}
