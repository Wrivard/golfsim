import assert from "node:assert/strict";
import test from "node:test";
import {
  BOOKING_DURATIONS, bookingPrice, durationMinutes, formatDuration, isOfferedDuration,
} from "@workspace/booking-domain";
import { CreatePublicBookingBody, GetStaffAvailabilityQueryParams } from "@workspace/api-zod";
import { bookingRequestSchema, staffBookingSchema } from "./booking-input";
import { bookingEditSchema, isEditedSlotAvailable } from "./booking-edit";
import { getOptimizedStartTimes, type BookingRecord, type DaySchedule } from "./booking-logic";
import { isStaffSlotAvailable } from "./staff-booking";
import { closureOccupancy } from "./availability-closures";
import { calendarEventForBooking, parseCalendarEvent } from "./googleCalendar";
import { bookingTemplate } from "./booking-emails";
import { recurrenceDates, seasonEnd } from "./recurrence";

const date = new Date(2026, 9, 16);
const base = {
  name: "Fixture", email: "fixture@example.invalid", phone: "555-0100", date: "2026-10-16",
  time: "10:00", bayType: "1", players: 2, duration: "0.5h",
};
const at = (time: string) => {
  const [hours, minutes] = time.split(":").map(Number);
  const day = new Date(date);
  day.setHours(hours, minutes, 0, 0);
  return day.toISOString();
};
const record = (time: string, minutes = 30, bay = "1"): BookingRecord => ({
  id: `${bay}-${time}`, simulatorId: bay, customerName: "Fixture",
  startTime: at(time), endTime: new Date(+new Date(at(time)) + minutes * 60000).toISOString(),
});

test("nine sale durations share readable labels and explicitly unknown prices on unpriced options", () => {
  assert.deepEqual(BOOKING_DURATIONS.map(d => d.minutes), [30, 60, 90, 120, 150, 180, 210, 240, 300]);
  assert.deepEqual(BOOKING_DURATIONS.map(d => bookingPrice(d.value)), [null, 25, null, 56, null, 84, null, 112, null]);
  for (const unpriced of ["0h30", 30, "1.5h", "1h30", 90, "2.5h", "2h30", 150, "3.5h", "3h30", 210, "5h", 300] as const) {
    assert.equal(bookingPrice(unpriced), null, String(unpriced));
  }
  for (const value of ["0.5h", "0h30"]) {
    assert.equal(durationMinutes(value), 30);
    assert.equal(formatDuration(value), "30 min");
  }
  assert.equal(formatDuration("1.5h"), "1 h 30 min");
  assert.equal(formatDuration("2.5h"), "2 h 30 min");
  assert.equal(formatDuration("3.5h"), "3 h 30 min");
  assert.equal(formatDuration("5h"), "5 h");
  assert.equal(formatDuration("invalid"), "Durée inconnue");
  assert.equal(isOfferedDuration("1.5h"), true);
  assert.equal(isOfferedDuration("2.5h"), true);
  assert.equal(isOfferedDuration("3.5h"), true);
  assert.equal(isOfferedDuration("5h"), true);
  assert.equal(isOfferedDuration("4.5h"), false);
  assert.equal(isOfferedDuration("4h30"), false);
  assert.equal(bookingPrice("4h30"), null);
});

test("public, staff, edit and generated contracts accept precisely the new sales catalogue", () => {
  for (const {value, minutes} of BOOKING_DURATIONS) {
    assert.equal(bookingRequestSchema.safeParse({...base, duration:value}).success, true);
    assert.equal(staffBookingSchema.safeParse({...base, duration:value}).success, true);
    assert.equal(bookingEditSchema.safeParse({duration:value}).success, true);
    assert.equal(CreatePublicBookingBody.safeParse({...base, duration:value, turnstileToken:"fixture"}).success, true);
    assert.equal(GetStaffAvailabilityQueryParams.safeParse({date, duration:minutes}).success, true);
  }
  for (const duration of ["0h", "30min", "4.5h", "6h", "30garbage"]) {
    assert.equal(staffBookingSchema.safeParse({...base, duration}).success, false, duration);
    assert.equal(bookingRequestSchema.safeParse({...base, duration}).success, false, duration);
  }
  for (const duration of [0, 15, 30.5, 270, 360]) {
    assert.equal(GetStaffAvailabilityQueryParams.safeParse({date, duration}).success, false);
  }
  // An imported duration can be retained when only contact data is changed.
  assert.equal(bookingEditSchema.safeParse({name:"Nouveau nom", notes:"Correction"}).success, true);
  assert.equal(CreatePublicBookingBody.safeParse({...base,time:"24:30",turnstileToken:"fixture"}).success,true);
});

test("adjacent half-hour reservations fit exactly and revalidation rejects a stale competing request", () => {
  for (const bay of ["1","2","3","4"]) {
    const occupancy = [record("10:00", 30, bay)];
    assert.equal(isStaffSlotAvailable(date,"09:30",30,bay,occupancy),true);
    assert.equal(isStaffSlotAvailable(date,"10:00",30,bay,occupancy),false);
    assert.equal(isStaffSlotAvailable(date,"10:30",30,bay,occupancy),true);
    assert.equal(isStaffSlotAvailable(date,"09:30",60,bay,occupancy),false);
    assert.equal(isStaffSlotAvailable(date,"10:30",120,bay,occupancy),true);
    assert.equal(isEditedSlotAvailable("different",date,"10:00",30,bay,occupancy),false);
    assert.equal(isEditedSlotAvailable(occupancy[0].id,date,"10:00",30,bay,occupancy),true);
    // Same available result observed by two requests, rechecked after the first saves.
    const initiallyFree: BookingRecord[] = [];
    assert.equal(isStaffSlotAvailable(date,"10:00",30,bay,initiallyFree),true);
    initiallyFree.push(record("10:00",30,bay));
    assert.equal(isStaffSlotAvailable(date,"10:00",30,bay,initiallyFree),false);
  }
});

test("physical and public-only closures retain their audience and exact boundary behaviour", () => {
  const closure = {
    id:"fixture",kind:"physical" as const,title:"Fermeture",startDate:"2026-10-16",endDate:"2026-10-16",
    startMinute:600,endMinute:630,bayIds:["1"],createdAt:new Date(),
  };
  const closed = closureOccupancy([closure],"2026-10-16","staff");
  assert.equal(isStaffSlotAvailable(date,"10:00",30,"1",closed),false);
  assert.equal(isStaffSlotAvailable(date,"10:30",30,"1",closed),true);
  assert.equal(isStaffSlotAvailable(date,"10:00",30,"2",closed),true);
  const publicOnly = {...closure,kind:"online_until" as const};
  assert.equal(closureOccupancy([publicOnly],"2026-10-16","staff").length,0);
  assert.ok(closureOccupancy([publicOnly],"2026-10-16","public").length>0);
});

test("late half-hours obey last start and closing independently", () => {
  const schedule:DaySchedule={openHour:8,openMinute:0,lastBookingHour:25,lastBookingMinute:30,closeHour:26,closeMinute:0};
  for (const time of ["23:30","24:00","24:30","25:30"]) {
    assert.equal(isStaffSlotAvailable(date,time,30,"1",[],schedule),true,time);
  }
  assert.equal(isStaffSlotAvailable(date,"26:00",30,"1",[],schedule),false);
  assert.equal(isStaffSlotAvailable(date,"25:30",60,"1",[],schedule),false);
  const cutoff = {...schedule,lastBookingHour:22,lastBookingMinute:0};
  assert.equal(isStaffSlotAvailable(date,"21:30",240,"1",[],cutoff),true);
  assert.equal(isStaffSlotAvailable(date,"22:00",30,"1",[],cutoff),true);
  assert.equal(isStaffSlotAvailable(date,"22:30",30,"1",[],cutoff),false);
  const importedOnRealDate=record("24:30");
  assert.equal(isStaffSlotAvailable(date,"24:30",30,"1",[importedOnRealDate],schedule),false);
  const overnightClosure={
    id:"night",kind:"physical" as const,title:"Fermeture",startDate:"2026-10-17",endDate:"2026-10-17",
    startMinute:0,endMinute:60,bayIds:["1"],createdAt:new Date(),
  };
  const closed=closureOccupancy([overnightClosure],"2026-10-17","staff");
  assert.equal(isStaffSlotAvailable(date,"24:30",30,"1",closed,schedule),false);
});

test("a genuine half-hour gap is offered and can host consecutive league sessions", () => {
  const occupancy=[record("08:00",120),record("10:30",120)];
  const slots=getOptimizedStartTimes(date,30,occupancy,[{id:"1",name:"Baie 1"}]);
  assert.ok(slots.some(s=>s.time===at("10:00")));
  const end=seasonEnd("2026-10-16");
  const days=recurrenceDates("2026-10-16",end,[5]);
  assert.equal(end,"2027-04-30");
  assert.ok(days.length>1 && days.length<=104);
  for(const day of days) assert.equal(isStaffSlotAvailable(new Date(`${day}T00:00:00`),"10:00",30,"1",[]),true);
});

test("Google writes, imports and public email preserve exact thirty-minute boundaries", () => {
  for(const time of ["10:00","23:30","24:30"]) {
    const event=calendarEventForBooking({...base,id:"fixture",date:new Date("2026-10-16T00:00:00Z"),time});
    assert.equal(+new Date(event.end.dateTime)-+new Date(event.start.dateTime),30*60000);
    assert.match(event.description,/Durée: 30 min/);
    // Google returns offset timestamps, unlike its local-time write payload.
    const imported=parseCalendarEvent({...event,id:"fixture",start:{dateTime:`${event.start.dateTime}-04:00`},end:{dateTime:`${event.end.dateTime}-04:00`}});
    assert.equal(durationMinutes(imported!.duration),30);
    assert.equal(imported!.time,time);
  }
  for(const audience of ["owner","customer"] as const){
    const mail=bookingTemplate([{...base,date:new Date("2026-10-16T00:00:00Z"),id:"fixture",notes:null}],audience);
    assert.match(mail.text,/30 min/);
    assert.doesNotMatch(mail.text,/0\.5h|0\s*\$|12[.,]50|14\s*\$/);
  }
});

test("ninety-minute sessions integrate with slot optimization, Calendar round-trip and emails without a fabricated price", () => {
  const schedule: DaySchedule = { openHour: 8, openMinute: 0, lastBookingHour: 22, lastBookingMinute: 0, closeHour: 23, closeMinute: 0 };
  const occupancy = [record("08:00", 120, "1"), record("11:30", 120, "1")];
  const slots = getOptimizedStartTimes(date, 90, occupancy, [{ id: "1", name: "Baie 1" }], schedule);
  const gapSlot = slots.find(s => s.time === at("10:00"));
  assert.ok(gapSlot, "90-minute gap 10:00-11:30 must be offered");
  assert.equal(gapSlot.label, "Meilleur choix", "exact 90-minute gap fill should rank as best choice");
  assert.equal(gapSlot.breakdown?.perfectFit, 20000);
  assert.equal(slots.some(s => s.time === at("21:30")), true);
  assert.equal(slots.some(s => s.time === at("22:00")), false, "22:00 + 90 min exceeds 23:00 close");
  for (const bay of ["1", "2", "3", "4"]) {
    assert.equal(isStaffSlotAvailable(date, "10:00", 90, bay, [record("11:30", 60, bay)], schedule), true);
    assert.equal(isStaffSlotAvailable(date, "10:30", 90, bay, [record("11:30", 60, bay)], schedule), false);
  }
  const event = calendarEventForBooking({ ...base, duration: "1.5h", id: "fixture-90", date: new Date("2026-10-16T00:00:00Z"), time: "10:30" });
  assert.equal(+new Date(event.end.dateTime) - +new Date(event.start.dateTime), 90 * 60000);
  assert.match(event.description, /Durée: 1 h 30 min/);
  const imported = parseCalendarEvent({ ...event, id: "fixture-90", start: { dateTime: `${event.start.dateTime}-04:00` }, end: { dateTime: `${event.end.dateTime}-04:00` } });
  assert.equal(durationMinutes(imported!.duration), 90);
  assert.equal(imported!.time, "10:30");
  for (const audience of ["owner", "customer"] as const) {
    const mail = bookingTemplate([{ ...base, duration: "1.5h", date: new Date("2026-10-16T00:00:00Z"), id: "fixture-90", notes: null }], audience);
    assert.match(mail.text, /1 h 30 min/);
    assert.doesNotMatch(mail.text, /1\.5h|0\s*\$|37[.,]50|42\s*\$/);
  }
});

test("2 h 30, 3 h 30 and 5 h sessions integrate with optimization, closing boundaries, Calendar and emails", () => {
  const schedule: DaySchedule = { openHour: 8, openMinute: 0, lastBookingHour: 22, lastBookingMinute: 0, closeHour: 23, closeMinute: 0 };
  const cases = [
    { value: "2.5h", minutes: 150, label: /2 h 30 min/, lastValid: "20:30", firstInvalid: "21:00", forbiddenPrice: /2\.5h|0\s*\$|70\s*\$/ },
    { value: "3.5h", minutes: 210, label: /3 h 30 min/, lastValid: "19:30", firstInvalid: "20:00", forbiddenPrice: /3\.5h|0\s*\$|98\s*\$/ },
    { value: "5h", minutes: 300, label: /5 h/, lastValid: "18:00", firstInvalid: "18:30", forbiddenPrice: /0\s*\$|140\s*\$/ },
  ] as const;
  for (const c of cases) {
    const slots = getOptimizedStartTimes(date, c.minutes, [], [{ id: "1", name: "Baie 1" }], schedule);
    assert.equal(slots.some(s => s.time === at(c.lastValid)), true, `${c.value} should allow ${c.lastValid}`);
    assert.equal(slots.some(s => s.time === at(c.firstInvalid)), false, `${c.value} must reject ${c.firstInvalid}`);
    assert.equal(isStaffSlotAvailable(date, c.lastValid, c.minutes, "1", [], schedule), true);
    assert.equal(isStaffSlotAvailable(date, c.firstInvalid, c.minutes, "1", [], schedule), false);
    const event = calendarEventForBooking({ ...base, duration: c.value, id: `fixture-${c.minutes}`, date: new Date("2026-10-16T00:00:00Z"), time: "10:00" });
    assert.equal(+new Date(event.end.dateTime) - +new Date(event.start.dateTime), c.minutes * 60000);
    const imported = parseCalendarEvent({ ...event, id: `fixture-${c.minutes}`, start: { dateTime: `${event.start.dateTime}-04:00` }, end: { dateTime: `${event.end.dateTime}-04:00` } });
    assert.equal(durationMinutes(imported!.duration), c.minutes);
    for (const audience of ["owner", "customer"] as const) {
      const mail = bookingTemplate([{ ...base, duration: c.value, date: new Date("2026-10-16T00:00:00Z"), id: `fixture-${c.minutes}`, notes: null }], audience);
      assert.match(mail.text, c.label);
      assert.doesNotMatch(mail.text, c.forbiddenPrice);
    }
  }
});

test("mixed 9-duration simulation and overnight 5 h boundaries maintain zero overlaps and exact gap fits", () => {
  const bays = [1, 2, 3, 4].map(n => ({ id: String(n), name: `Baie ${n}` }));
  const schedule: DaySchedule = { openHour: 8, openMinute: 0, lastBookingHour: 22, lastBookingMinute: 0, closeHour: 23, closeMinute: 0 };
  const allDurations = BOOKING_DURATIONS.map(d => d.minutes);
  for (const seed of [13, 37, 101, 257]) {
    let s = seed;
    const nextRand = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 16);
    const placed: BookingRecord[] = [];
    for (let i = 0; i < 40; i++) {
      const dur = allDurations[nextRand() % allDurations.length];
      const slots = getOptimizedStartTimes(date, dur, placed, bays, schedule);
      if (slots.length === 0) continue;
      const pick = slots[nextRand() % slots.length];
      const start = new Date(pick.time);
      const end = new Date(start.getTime() + dur * 60000);
      for (const existing of placed) {
        if (existing.simulatorId !== pick.assignedBayId) continue;
        const eStart = new Date(existing.startTime);
        const eEnd = new Date(existing.endTime);
        assert.ok(end <= eStart || start >= eEnd, `overlap on bay ${pick.assignedBayId} for ${dur}m`);
      }
      placed.push({ id: `${seed}-${i}`, simulatorId: pick.assignedBayId, startTime: start.toISOString(), endTime: end.toISOString(), customerName: "sim" });
    }
    assert.ok(placed.length >= 12, `expected realistic fill for seed ${seed}`);
  }
  // Exact gap fills for 2 h 30 (150m), 3 h 30 (210m) and 5 h (300m)
  for (const [gapStart, gapEnd, dur] of [["10:00", "12:30", 150], ["10:00", "13:30", 210], ["10:00", "15:00", 300]] as const) {
    const occ = [record("08:00", 120, "1"), record(gapEnd, 120, "1")];
    const slots = getOptimizedStartTimes(date, dur, occ, [{ id: "1", name: "Baie 1" }], schedule);
    const fit = slots.find(sl => sl.time === at(gapStart));
    assert.ok(fit, `expected exact ${dur}m gap ${gapStart}-${gapEnd}`);
    assert.equal(fit.breakdown?.perfectFit, 20000);
    assert.equal(fit.label, "Meilleur choix");
  }
  // Overnight ceiling (close 02:00 / 26:00, last start 24:00)
  const overnight: DaySchedule = { openHour: 8, openMinute: 0, lastBookingHour: 24, lastBookingMinute: 0, closeHour: 26, closeMinute: 0 };
  assert.equal(isStaffSlotAvailable(date, "21:00", 300, "1", [], overnight), true);
  assert.equal(isStaffSlotAvailable(date, "21:30", 300, "1", [], overnight), false);
  assert.equal(isStaffSlotAvailable(date, "22:30", 210, "1", [], overnight), true);
  assert.equal(isStaffSlotAvailable(date, "23:00", 210, "1", [], overnight), false);
});
