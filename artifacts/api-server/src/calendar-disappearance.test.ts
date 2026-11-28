import test from "node:test";
import assert from "node:assert/strict";
import type { Booking } from "@workspace/db/schema";

test("sync preserves a linked booking omitted from a list while its Google event still exists", async () => {
  Object.assign(process.env, {
    DATABASE_PROVIDER: "neon", NEON_DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:1/fixture",
    VERCEL: "1", VERCEL_ENV: "production", CALENDAR_ENABLED: "true", BOOKING_HISTORY_ENABLED: "false",
  });
  const { pool } = await import("@workspace/db");
  pool.query = (async () => ({ rows: [{ source: "fixture-source", ready: true }], rowCount: 1 })) as unknown as typeof pool.query;
  pool.connect = (async () => ({
    query: async () => ({ rows: [{ locked: true }] }), release() {},
  })) as unknown as typeof pool.connect;
  const { storage } = await import("./storage");
  const { google } = await import("googleapis");
  const { calendarEventForBooking, syncCalendarToDatabase } = await import("./googleCalendar");
  const day = new Date(); day.setUTCDate(day.getUTCDate() + 5); day.setUTCHours(0, 0, 0, 0);
  const original: Booking = { id: "fixture-booking", name: "Fixture", email: "fixture@example.invalid", phone: null,
    date: day, time: "18:30", duration: "3h", bayType: "2", players: 4, notes: null,
    calendarEventId: "fixture-event", createdAt: new Date() };
  let current: Booking | undefined = { ...original };
  let getMode: "existing" | "moved" | "missing" | "unavailable" = "existing";
  let listedEvents: any[] = [];
  let deleted = 0;
  storage.getAllBookings = async () => current ? [{ ...current }] : [];
  storage.getCalendarSettings = async () => undefined;
  storage.getOAuthToken = async () => ({ id: "fixture", provider: "google", accessToken: "fixture", refreshToken: null,
    expiresAt: new Date(Date.now() + 3600000), email: "fixture@example.invalid", tokenType: "Bearer",
    scope: null, createdAt: new Date(), updatedAt: new Date() });
  storage.getScheduleForDay = async () => undefined;
  storage.deleteBooking = async () => { current = undefined; deleted++; };
  storage.updateBookingByCalendarEventId = async (_id, updates) => { current = { ...current!, ...updates }; return current; };
  const factory = google.calendar;
  google.calendar = (() => ({
    events: {
      list: async () => ({ data: { items: listedEvents } }),
      get: async (_params: unknown, options: {timeout:number;retry:boolean}) => {
        assert.equal(options.timeout,8000);assert.equal(options.retry,false);
        if (getMode === "missing" || getMode === "unavailable")
          throw Object.assign(new Error("fixture"), { response: { status: getMode === "missing" ? 404 : 503 } });
        const date = new Date(day);
        if (getMode === "moved") date.setUTCMonth(date.getUTCMonth() + 8);
        const event = calendarEventForBooking({ ...original, date });
        const offset = new Intl.DateTimeFormat("en", { timeZone: "America/Toronto", timeZoneName: "shortOffset" })
          .formatToParts(new Date(`${date.toISOString().slice(0,10)}T18:30:00Z`))
          .find(p => p.type === "timeZoneName")!.value.match(/GMT([+-])(\d+)/)!;
        const suffix = `${offset[1]}${offset[2].padStart(2,"0")}:00`;
        return { data: { ...event, id: original.calendarEventId,
          start: { ...event.start, dateTime: event.start.dateTime + suffix },
          end: { ...event.end, dateTime: event.end.dateTime + suffix } } };
      },
    },
  })) as unknown as typeof factory;
  try {
    const first = await syncCalendarToDatabase();
    assert.equal(first.deleted, 0, "absence from the window must not by itself delete a still-existing event");
    assert.equal(first.updated, 0);
    assert.ok(current);
    getMode = "moved";
    const moved = await syncCalendarToDatabase();
    assert.equal(moved.deleted, 0);
    assert.equal(moved.updated, 1);
    assert.ok(current!.date > original.date, "a moved event outside the list window is followed, not lost");
    current = { ...original }; getMode = "unavailable";
    const unavailable = await syncCalendarToDatabase();
    assert.equal(unavailable.deleted, 0); assert.equal(unavailable.errors, 1); assert.ok(current);
    getMode = "missing";
    const missing = await syncCalendarToDatabase();
    assert.equal(missing.deleted, 1); assert.equal(deleted, 1); assert.equal(current, undefined);
    // Imports on adjacent dates must not collide merely because their clock times match.
    current = { ...original }; getMode = "existing";
    const makeEvent = (date: Date, id: string) => {
      const e = calendarEventForBooking({ ...original, date });
      return { ...e, id, extendedProperties: undefined,
        start: { ...e.start, dateTime: e.start.dateTime + "-05:00" },
        end: { ...e.end, dateTime: e.end.dateTime + "-05:00" } };
    };
    const adjacent = new Date(day); adjacent.setUTCDate(adjacent.getUTCDate() - 1);
    listedEvents = [makeEvent(day, "fixture-event"), makeEvent(adjacent, "new-import")];
    storage.createBookingWithConflictCheck = async (data, conflicts) => {
      assert.equal(conflicts([original]), false, "a booking tomorrow does not occupy today's same clock time");
      assert.equal(conflicts([{ ...original, date: data.date }]), true, "same-date overlapping booking still conflicts");
      assert.equal(conflicts([{ ...original, date: data.date, bayType: "3" }]), false);
      return { booking: { ...original, ...data, id: "new-import" }, conflict: false };
    };
    storage.updateBookingCalendarEventId = async () => {};
    const imported = await syncCalendarToDatabase();
    assert.equal(imported.imported, 1); assert.equal(imported.errors, 0);
  } finally { google.calendar = factory; }
});
