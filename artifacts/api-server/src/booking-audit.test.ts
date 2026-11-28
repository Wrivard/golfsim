import test from "node:test";
import assert from "node:assert/strict";
import { PgDialect } from "drizzle-orm/pg-core";

test("booking history: privacy, transactional lifecycle, rollback, origins and bounded filters", async () => {
  Object.assign(process.env, { DATABASE_PROVIDER: "neon",
    NEON_DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:1/fixture", BOOKING_HISTORY_ENABLED: "false" });
  const { db, pool } = await import("@workspace/db");
  const audit = await import("./booking-audit");
  const { storage } = await import("./storage");
  const dialect = new PgDialect();
  const secretContact = "PRIVATE CONTACT MUST NOT APPEAR";
  const input = { name: secretContact, email: secretContact, phone: secretContact, notes: secretContact,
    date: new Date("2027-01-15T00:00:00Z"), time: "18:30", duration: "30min", bayType: "2", players: 4 };
  assert.equal(JSON.stringify(audit.auditSnapshot(input)).includes(secretContact), false);
  assert.equal((await audit.listBookingHistory(audit.historyQuery.parse({}))).enabled, false);
  assert.equal(audit.historyQuery.safeParse({ from: "2026-02-30" }).success, false);
  assert.equal(audit.historyQuery.safeParse({ from: "2026-12-01", to: "2026-11-01" }).success, false);
  assert.equal(audit.historyQuery.safeParse({ page: 0 }).success, false);
  assert.equal(audit.historyQuery.safeParse({ page: 100001 }).success, false);
  assert.equal(audit.historyQuery.safeParse({ action: "drop" }).success, false);
  const queries: { text: string; values: any[] }[] = [];
  pool.query = (async (text: string, values: any[] = []) => {
    queries.push({ text, values });
    if (text.startsWith("WITH filtered")) return { rows: [{ total: 0, events: [] }] };
    return { rows: [{ source: "fixture-source", ready: true }] };
  }) as unknown as typeof pool.query;
  let rows: any[] = [], traces: { sql: string; params: any[] }[] = [], failJournal = false;
  db.transaction = (async (action: (tx: any) => Promise<any>) => {
    let staged = rows.map(b => ({ ...b }));
    const stagedTraces: typeof traces = [];
    const where = () => {
      const result: any = Promise.resolve(staged.map(b => ({ ...b })));
      result.for = () => Promise.resolve(staged.map(b => ({ ...b })));
      return result;
    };
    const tx = {
      execute: async (query: any) => {
        const q = dialect.sqlToQuery(query);
        if (q.sql.includes("INSERT INTO gsim_booking_history")) {
          if (failJournal) throw new Error("fixture journal unavailable");
          stagedTraces.push(q);
        }
        return { rows: [] };
      },
      insert: () => ({ values: (value: any) => ({ returning: async () => {
        const b = { ...value, id: "fixture-booking", calendarEventId: value.calendarEventId ?? null, createdAt: new Date() };
        staged.push(b); return [{ ...b }];
      } }) }),
      select: () => ({ from: () => ({ where, orderBy: () => Promise.resolve(staged) }) }),
      update: () => ({ set: (updates: any) => ({ where: () => ({ returning: async () => {
        staged = staged.map(b => ({ ...b, ...updates })); return staged.map(b => ({ ...b }));
      } }) }) }),
      delete: () => ({ where: () => ({ returning: async () => {
        const deleted = staged; staged = []; return deleted;
      } }) }),
    };
    const result = await action(tx);
    rows = staged; traces.push(...stagedTraces); return result;
  }) as typeof db.transaction;
  const disabled = await storage.createBooking(input);
  assert.ok(disabled); assert.equal(traces.length, 0);
  rows = []; process.env.BOOKING_HISTORY_ENABLED = "true";
  const request = { method: "POST", path: "/api/admin/bookings", session: { adminId: "verified-staff" },
    body: { ...input, actorId: "forged-actor" } } as any;
  await audit.withBookingAuditRequest(request, { statusCode: 201 } as any, async () => {
    const created = await storage.createBookingWithConflictCheck(input, () => false);
    assert.ok(created.booking);
    await storage.updateBookingCalendarEventId(created.booking!.id, "fixture-google");
    await storage.updateBooking(created.booking!.id, { time: "19:00", email: "another-private-contact" });
    await storage.deleteBooking(created.booking!.id);
  });
  assert.equal(rows.length, 0);
  const actions = traces.map(t => t.params[3]);
  assert.deepEqual(actions, ["pending", "created", "updated", "deleted"]);
  assert.ok(traces.every(t => t.params[4] === "staff" && t.params[5] === "verified-staff"));
  assert.ok(traces.every(t => t.params[7] === traces[0].params[7]), "one server correlation ID groups the operation");
  assert.ok(traces.every(t => !JSON.stringify(t.params).includes(secretContact)));
  assert.ok(traces.some(t => t.params.includes("Coordonnées ou notes modifiées ; valeurs non conservées dans l’historique.")));
  assert.ok(traces.at(-1)!.params.includes("fixture-google"), "Google linkage survives local deletion");

  traces = []; failJournal = true;
  await assert.rejects(storage.createBookingWithConflictCheck(input, () => false), /journal unavailable/);
  assert.equal(rows.length, 0); assert.equal(traces.length, 0);
  failJournal = false;
  await storage.createBookingWithConflictCheck(input, () => false);
  failJournal = true;
  await assert.rejects(storage.updateBooking("fixture-booking", { time: "22:00" }), /journal unavailable/);
  assert.equal(rows[0].time, "18:30", "history failure also rolls edits back");
  await assert.rejects(storage.deleteBooking("fixture-booking"), /journal unavailable/);
  assert.equal(rows.length, 1, "history failure rolls deletion back with its booking");
  failJournal = false;
  await audit.withBookingAuditRequest(request, { statusCode: 500 } as any, () => storage.deleteBooking("fixture-booking"));
  assert.equal(traces.at(-1)!.params[3], "compensated", "an incomplete creation is not labelled staff deletion");
  traces = [];
  await audit.withAuditOrigin("calendar", () => storage.createBookingWithConflictCheck(
    { ...input, calendarEventId: "imported-event" }, () => false));
  await audit.withAuditOrigin("calendar", () => storage.updateBookingCalendarEventId("fixture-booking", "imported-event"));
  assert.deepEqual(traces.map(t => t.params[3]), ["imported"], "unchanged import association does not fake another confirmation");
  assert.equal(traces[0].params[4], "calendar"); assert.equal(traces[0].params[5], null);
  await audit.withAuditOrigin("calendar", () => storage.updateBookingByCalendarEventId("imported-event", { time: "20:00" }));
  assert.equal(traces.at(-1)!.params[3], "updated"); assert.equal(traces.at(-1)!.params[4], "calendar");
  rows=[];traces=[];
  await audit.withBookingAuditRequest({...request,body:{seriesId:"11111111-1111-4111-8111-111111111111"}} as any,
    {statusCode:201} as any,()=>storage.createBookingWithConflictCheck(input,()=>false));
  await audit.withBookingAuditRequest({...request,method:"DELETE",path:"/api/admin/booking-series/11111111-1111-4111-8111-111111111111",body:{}} as any,
    {statusCode:200} as any,()=>storage.deleteBooking("fixture-booking"));
  assert.ok(traces.every(t=>t.params[4]==="league"&&t.params[5]==="verified-staff"));
  assert.equal(traces.at(-1)!.params[3],"deleted","an intentional series deletion is not a creation compensation");

  const failed = { ...request, path: "/api/book", session: {}, body: input };
  await audit.withBookingAuditRequest(failed, { statusCode: 409 } as any, async () => {});
  const failedQuery = queries.filter(q => q.text.includes("'failed'")).at(-1)!;
  assert.ok(failedQuery); assert.equal(failedQuery.values[3], "public");
  assert.ok(!JSON.stringify(failedQuery.values).includes(secretContact));
  const injected = "' OR TRUE; --";
  await audit.listBookingHistory(audit.historyQuery.parse({ page: 2, bookingId: injected, action: "deleted", bookingDate: "2026-11-27" }));
  const list = queries.at(-1)!;
  assert.ok(!list.text.includes(injected)); assert.ok(list.values.includes(injected));
  assert.equal(list.values.at(-1), 25); assert.ok(list.text.includes("LIMIT 25"));
  assert.ok(list.text.includes("after_snapshot->>'date'") && list.text.includes("OR before_snapshot->>'date'"),
    "a moved booking remains findable by its previous as well as its new date");
});
