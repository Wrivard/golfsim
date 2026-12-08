import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import bcrypt from "bcrypt";
import { trustedProductionOrigins } from "./runtime/request-origin";
import type { Booking } from "@workspace/db/schema";

test("only the two exact HTTPS Golf SIM production origins are aliases", () => {
  for (const canonical of ["https://golfsimsorel.ca","https://www.golfsimsorel.ca"]) {
    const allowed = trustedProductionOrigins(canonical);
    assert.equal(allowed.size,2);
    assert.equal(allowed.has("https://golfsimsorel.ca"),true);
    assert.equal(allowed.has("https://www.golfsimsorel.ca"),true);
    for (const foreign of ["http://golfsimsorel.ca","https://evil.golfsimsorel.ca","https://golfsimsorel.ca.evil.invalid","https://other.invalid"]) assert.equal(allowed.has(foreign),false);
  }
  assert.deepEqual([...trustedProductionOrigins("https://preview.example.invalid")],["https://preview.example.invalid"]);
});

test("real production bootstrap and staff routes authenticate, persist, reject and logout with isolated SQL", async () => {
  // This file runs in its own test process. Never inherit a real connection.
  Object.assign(process.env, {
    VERCEL: "1", VERCEL_ENV: "production", NODE_ENV: "production",
    SITE_URL: "https://golfsimsorel.ca", DATABASE_PROVIDER: "neon",
    NEON_DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:1/fixture",
    SESSION_SECRET: "isolated-session-fixture-never-production",
    CRON_SECRET: "isolated-cron-fixture-never-production",
    CALENDAR_ENABLED: "false", CONTACT_EMAIL_ENABLED: "false",
    BOOKING_HISTORY_ENABLED: "false",
    GOOGLE_CLIENT_ID: "fixture.apps.example.invalid", GOOGLE_CLIENT_SECRET: "fixture-only-not-a-real-secret",
  });
  const { runtimeSql } = await import("./runtime/sql");
  const records = new Map<string, {data: unknown; expires: Date}>();
  runtimeSql.query = async (text, values = []) => {
    const key = String(values[0]);
    if (text.includes("to_regclass")) return {rows:[{sessions:true,limits:true,leases:true,state:true}]};
    if (text.includes("gsim_rate_limits")) return {rows:[{hits:1}]};
    if (text.startsWith("SELECT data FROM gsim_sessions")) {
      const row = records.get(key);
      return {rows:row && +row.expires > Date.now() ? [{data:row.data}] : []};
    }
    if (text.startsWith("INSERT INTO gsim_sessions")) records.set(key, {data:JSON.parse(String(values[1])), expires:new Date(String(values[2]))});
    else if (text.startsWith("DELETE FROM gsim_sessions")) records.delete(key);
    else if (text.startsWith("UPDATE gsim_sessions")) {
      const row = records.get(key); if (row) row.expires = new Date(String(values[1]));
    } else throw new Error("Unexpected SQL in isolated test");
    return {rows:[],rowCount:1};
  };
  const { storage } = await import("./storage");
  const admin = {id:"fixture-admin",username:"fixture",passwordHash:await bcrypt.hash("fixture-password",4),role:"admin",createdAt:new Date()};
  storage.getAdminByUsername = async name => name === admin.username ? admin : undefined;
  storage.getAdminById = async id => id === admin.id ? admin : undefined;
  // Availability reads only isolated fixtures, never the real bookings database.
  const { pool } = await import("@workspace/db");
  pool.query = (async () => ({rows:[],rowCount:0})) as unknown as typeof pool.query;
  let calendarLockConnections=0;
  pool.connect = (async () => { calendarLockConnections++; return ({
    query: async (text: string) => ({rows:text.includes("pg_try_advisory_xact_lock")?[{locked:true}]:[]}),
    release() {},
  }); }) as unknown as typeof pool.connect;
  const bookings=new Map<string,Booking>();
  storage.getBookingsByDateRange = async (start,end) => [...bookings.values()].filter(b=>+b.date>=+start && +b.date<=+end);
  storage.getAllBookings = async () => [...bookings.values()];
  storage.getBooking = async id => bookings.get(id);
  storage.updateBookingWithConflictCheck = async (id,updates,conflicts,beforeSave) => {
    const current=bookings.get(id);
    if(!current)return {booking:null,conflict:false};
    if(conflicts([...bookings.values()].filter(b=>b.id!==id),current))return {booking:null,conflict:true};
    const next={...current,...updates};
    if(beforeSave)await beforeSave(next,current);
    bookings.set(id,next);return {booking:next,conflict:false};
  };
  let nextBookingId=0;
  storage.createBookingWithConflictCheck = async (input,conflicts) => {
    if(conflicts([...bookings.values()])) return {booking:null,conflict:true};
    const booking:Booking={...input,id:`fixture-booking-${++nextBookingId}`,phone:input.phone??null,
      notes:input.notes??null,calendarEventId:null,createdAt:new Date()};
    bookings.set(booking.id,booking);
    return {booking,conflict:false};
  };
  storage.updateBookingCalendarEventId = async (id,eventId,contact) => {
    assert.deepEqual(contact,{source:"personnel",granted:false});
    bookings.get(id)!.calendarEventId=eventId;
  };
  storage.deleteBooking = async id => {bookings.delete(id);};
  storage.getCalendarSettings = async () => undefined;
  storage.getOAuthToken = async () => ({
    id:"fixture-oauth",provider:"google",accessToken:"fixture-only-access-token",refreshToken:null,
    expiresAt:new Date(Date.now()+3600000),scope:"https://www.googleapis.com/auth/calendar",tokenType:"Bearer",
    email:"fixture@example.invalid",createdAt:new Date(),updatedAt:new Date(),
  });
  const {google}=await import("googleapis");
  const calendarWrites: {calendarId:string;requestBody:{start:{dateTime:string};end:{dateTime:string}}}[]=[];
  const originalCalendar=google.calendar;
  const calendarEdits:string[]=[],calendarDeletes:string[]=[];
  let rejectEdit=false,rejectDelete=false;
  let deleteFailureStatus=503;
  google.calendar=(()=>({
    events:{
      insert:async (input:typeof calendarWrites[number])=>{
        assert.equal(input.calendarId,"primary");
        calendarWrites.push(input);
        return {data:{id:`fixture-event-${calendarWrites.length}`}};
      },
      patch:async (input:{eventId:string})=>{
        if(rejectEdit)throw Object.assign(new Error("Fixture Google failure"),{code:503});
        calendarEdits.push(input.eventId);return {data:{id:input.eventId}};
      },
      delete:async (input:{eventId:string})=>{
        if(rejectDelete)throw Object.assign(new Error("Fixture Google failure"),{code:deleteFailureStatus});
        calendarDeletes.push(input.eventId);return {data:{}};
      },
    },
  })) as unknown as typeof google.calendar;
  storage.getScheduleForDay = async dayOfWeek => ({
    id:String(dayOfWeek+1),dayOfWeek,openHour:8,openMinute:0,lastBookingHour:22,lastBookingMinute:0,
    closeHour:26,closeMinute:0,updatedAt:new Date(),
  });
  const { initializedApp } = await import("./bootstrap");
  const server = createServer(await initializedApp());
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const base = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const headers = {"Content-Type":"application/json",Origin:"https://www.golfsimsorel.ca","X-Forwarded-Proto":"https"};
  try {
    const login = (password: string) => fetch(base+"/api/auth/login",{method:"POST",headers,body:JSON.stringify({username:"fixture",password})});
    assert.equal((await fetch(base+"/api/book/batch",{method:"POST",headers,body:JSON.stringify({items:[{date:"2026-10-16",time:"08:01",bayType:"1",duration:"1h"}]})})).status,410);
    for (const endpoint of ["/api/reservations","/api/admin/email-contacts/backfill-preview","/api/admin/booking-history"]) {
      assert.equal((await fetch(base+endpoint,{headers})).status,401);
    }
    for (const endpoint of ["/api/admin/email-contacts/backfill","/api/admin/email-contacts/withdrawal"]) {
      assert.equal((await fetch(base+endpoint,{method:"POST",headers,body:"{}"})).status,401);
    }
    assert.equal((await login("wrong")).status,401);
    const response = await login("fixture-password");
    assert.equal(response.status,200);
    assert.equal((await response.json() as {ok:boolean}).ok,true);
    const setCookie = response.headers.get("set-cookie")!;
    assert.match(setCookie,/HttpOnly/); assert.match(setCookie,/Secure/);
    const cookie = setCookie.split(";")[0];
    const locksBeforeHistory=calendarLockConnections;
    const history = await fetch(base+"/api/admin/booking-history",{headers:{...headers,cookie}});
    assert.equal(history.status,200);
    assert.equal(history.headers.get("cache-control"),"no-store");
    assert.equal((await history.json() as {enabled:boolean}).enabled,false);
    assert.equal(calendarLockConnections,locksBeforeHistory,"read-only history stays usable without taking the Google/source lock");
    assert.equal((await fetch(base+"/api/admin/booking-history?page=0",{headers:{...headers,cookie}})).status,400);
    const postBooking = (date:string,duration:string,time="10:00",sessionCookie=cookie) => fetch(base+"/api/admin/bookings",{
      method:"POST",headers:{...headers,cookie:sessionCookie},
      body:JSON.stringify({date,duration,time,bayType:"1",players:2,name:"Fixture 2027",email:"fixture@example.invalid",phone:"555-555-0100"}),
    });
    for (let i=0;i<2;i++) {
      const reload = await fetch(base+"/api/auth/session",{headers:{...headers,cookie}});
      assert.equal((await reload.json() as {authenticated:boolean}).authenticated,true);
    }
    // The year is not an authorization boundary: all sales durations work in 2027.
    for (const date of ["2026-12-18","2027-01-15","2027-04-30","2027-12-31"]) {
      for (const duration of [30,60,120,180,240]) {
        const slots=await fetch(`${base}/api/admin/availability/optimized?date=${date}&duration=${duration}`,{headers:{...headers,cookie}});
        assert.equal(slots.status,200,`${date} / ${duration}`);
        const data=await slots.json() as {ok:boolean;slots:unknown[];meta:{date:string}};
        assert.equal(data.ok,true);assert.equal(data.meta.date,date);assert.ok(data.slots.length>0);
      }
    }
    // Exercise the real POST route and Calendar payload, not a mocked HTTP success.
    // Only the persistence/provider boundaries are simulated; no external event is sent.
    process.env.CALENDAR_ENABLED="true";
    const durations=[["0.5h",30],["1h",60],["1.5h",90],["2h",120],["2.5h",150],["3h",180],["3.5h",210],["4h",240],["5h",300]] as const;
    for(let month=1;month<=12;month++){
      const date=`2027-${String(month).padStart(2,"0")}-15`;
      for(const [duration,minutes] of durations){
        bookings.clear();
        const saved=await postBooking(date,duration);
        assert.equal(saved.status,201,`POST ${date} / ${duration}`);
        const result=await saved.json() as {ok:boolean;booking:Booking};
        assert.equal(result.ok,true);assert.ok(result.booking.calendarEventId);
        const listed=await fetch(base+"/api/admin/bookings",{headers:{...headers,cookie}});
        assert.equal(listed.status,200);
        const data=await listed.json() as {ok:boolean;bookings:(Omit<Booking,"date">&{date:string})[]};
        const stored=data.bookings.find(b=>b.id===result.booking.id)!;
        assert.ok(stored);assert.equal(stored.date.slice(0,10),date);
        assert.equal(stored.duration,duration);assert.equal(stored.calendarEventId,result.booking.calendarEventId);
        const event=calendarWrites.at(-1)!;
        assert.ok(event.requestBody.start.dateTime.startsWith(date));
        assert.equal(+new Date(event.requestBody.end.dateTime)-+new Date(event.requestBody.start.dateTime),minutes*60000);
        const before=calendarWrites.length;
        assert.equal((await postBooking(date,duration)).status,409,"a conflicting retry must not duplicate the booking");
        assert.equal(calendarWrites.length,before);
      }
    }
    bookings.clear();
    assert.equal((await postBooking("2027-12-31","0.5h","24:30")).status,409,"the configured 22:00 last start still applies in 2027");
    const regularSchedule=storage.getScheduleForDay;
    storage.getScheduleForDay=async dayOfWeek=>({
      ...(await regularSchedule(dayOfWeek))!,lastBookingHour:25,lastBookingMinute:30,
    });
    // Exercise real edit/delete handlers while provider and persistence stay isolated.
    const editFixture=await postBooking("2027-12-19","0.5h","18:00");
    assert.equal(editFixture.status,201);
    const target=(await editFixture.json() as {booking:Booking}).booking;
    const edit=(time:string,sessionCookie=cookie)=>fetch(base+`/api/admin/bookings/${target.id}`,{
      method:"PUT",headers:{...headers,cookie:sessionCookie},body:JSON.stringify({date:"2027-12-20",time,duration:"0.5h",bayType:"3"}),
    });
    assert.equal((await edit("18:30","")).status,401);
    assert.equal((await edit("18:30")).status,200);
    assert.equal(bookings.get(target.id)!.time,"18:30");
    assert.equal(bookings.get(target.id)!.date.toISOString().slice(0,10),"2027-12-20");
    assert.equal(calendarEdits.length,1);
    rejectEdit=true;
    assert.equal((await edit("19:00")).status,500);
    assert.equal(bookings.get(target.id)!.time,"18:30");
    rejectEdit=false;
    const remove=()=>fetch(base+`/api/admin/bookings/${target.id}`,{method:"DELETE",headers:{...headers,cookie}});
    rejectDelete=true;
    const unconfirmedRemoval=await remove();
    assert.equal(unconfirmedRemoval.status,503);
    assert.match((await unconfirmedRemoval.json() as {message:string}).message,/conservée/);
    assert.ok(bookings.has(target.id));
    rejectDelete=false;
    assert.equal((await remove()).status,200);assert.equal(bookings.has(target.id),false);
    assert.equal(calendarDeletes.length,1);assert.equal((await remove()).status,404);
    const missingFixture=await postBooking("2027-12-19","0.5h","18:00");
    assert.equal(missingFixture.status,201);
    const missingId=(await missingFixture.json() as {booking:Booking}).booking.id;
    rejectDelete=true;deleteFailureStatus=404;
    assert.equal((await fetch(base+`/api/admin/bookings/${missingId}`,{method:"DELETE",headers:{...headers,cookie}})).status,200);
    assert.equal(bookings.has(missingId),false,"a confirmed Google 404 still allows idempotent local removal");
    rejectDelete=false;

    const midnight=await postBooking("2027-12-31","0.5h","24:30");
    assert.equal(midnight.status,201);
    assert.ok(calendarWrites.at(-1)!.requestBody.start.dateTime.startsWith("2028-01-01T00:30"));
    storage.getScheduleForDay=regularSchedule;
    const beforeExpiry={bookings:bookings.size,events:calendarWrites.length};
    for(const row of records.values()) row.expires=new Date(0);
    for(const date of ["2026-12-18","2027-01-15"]){
      const expired=await fetch(`${base}/api/admin/availability/optimized?date=${date}&duration=60`,{headers:{...headers,cookie}});
      assert.equal(expired.status,401);
      assert.equal((await expired.json() as {message:string}).message,"Non autorisé");
      const rejected=await postBooking(date,"1h");
      assert.equal(rejected.status,401);
      assert.deepEqual({bookings:bookings.size,events:calendarWrites.length},beforeExpiry);
    }
    const renewed=await login("fixture-password");
    assert.equal(renewed.status,200);
    const renewedCookie=renewed.headers.get("set-cookie")!.split(";")[0];
    const future=await fetch(base+"/api/admin/availability/optimized?date=2027-01-15&duration=60",{headers:{...headers,cookie:renewedCookie}});
    assert.equal(future.status,200);
    assert.equal((await postBooking("2027-01-15","1h","10:00",renewedCookie)).status,201,"reauthentication restores real creation for 2027");
    const rejected = await fetch(base+"/api/auth/login",{method:"POST",headers:{...headers,Origin:"https://other.invalid"},body:"{}"});
    assert.equal(rejected.status,403);
    assert.equal((await fetch(base+"/api/auth/logout",{method:"POST",headers:{...headers,cookie:renewedCookie}})).status,200);
    assert.equal((await (await fetch(base+"/api/auth/session",{headers:{...headers,cookie:renewedCookie}})).json() as {authenticated:boolean}).authenticated,false);
  } finally {
    google.calendar=originalCalendar;
    await new Promise<void>(resolve => server.close(()=>resolve()));
  }
});
