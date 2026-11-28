import type { calendar_v3 } from "googleapis";

/**
 * events.list is a window, not proof of deletion (an event may have moved).
 * Bound lookups per maintenance run; unresolved rows stay intact and source stays pending.
 */
export async function reconcileCalendarWindow(calendar: calendar_v3.Calendar, calendarId: string,
  events: calendar_v3.Schema$Event[], bookings: { calendarEventId: string | null; date: Date }[],
  timeMin: Date, timeMax: Date) {
  const returned = new Set(events.map(e => e.id));
  const candidates = [...new Set(bookings.filter(b => b.calendarEventId && b.date >= timeMin && b.date < timeMax
    && !returned.has(b.calendarEventId)).map(b => b.calendarEventId!))];
  const recovered: calendar_v3.Schema$Event[] = [];
  const removed = new Set<string>();
  let errors = Math.max(0, candidates.length - 8);
  for (let i = 0; i < Math.min(8, candidates.length); i += 4) {
    await Promise.all(candidates.slice(i, Math.min(i + 4, 8)).map(async eventId => {
      try {
        const response = await calendar.events.get({ calendarId, eventId }, { timeout: 8_000, retry: false });
        if (response.data?.id !== eventId) { errors++; return; }
        recovered.push(response.data);
      } catch (error) {
        const e = error as { code?: unknown; response?: { status?: number } };
        const status = Number(e.response?.status ?? e.code);
        if (status === 404 || status === 410) removed.add(eventId);
        else errors++;
      }
    }));
  }
  return { events: [...events, ...recovered], removed, errors };
}
