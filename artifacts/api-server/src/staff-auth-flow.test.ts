import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import bcrypt from "bcrypt";
import { trustedProductionOrigins } from "./runtime/request-origin";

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
  pool.connect = (async () => ({
    query: async (text: string) => ({rows:text.includes("pg_try_advisory_xact_lock")?[{locked:true}]:[]}),
    release() {},
  })) as unknown as typeof pool.connect;
  storage.getBookingsByDateRange = async () => [];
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
    for (const endpoint of ["/api/reservations","/api/admin/email-contacts/backfill-preview"]) {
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
    for(const row of records.values()) row.expires=new Date(0);
    for(const date of ["2026-12-18","2027-01-15"]){
      const expired=await fetch(`${base}/api/admin/availability/optimized?date=${date}&duration=60`,{headers:{...headers,cookie}});
      assert.equal(expired.status,401);
      assert.equal((await expired.json() as {message:string}).message,"Non autorisé");
    }
    const renewed=await login("fixture-password");
    assert.equal(renewed.status,200);
    const renewedCookie=renewed.headers.get("set-cookie")!.split(";")[0];
    const future=await fetch(base+"/api/admin/availability/optimized?date=2027-01-15&duration=60",{headers:{...headers,cookie:renewedCookie}});
    assert.equal(future.status,200);
    const rejected = await fetch(base+"/api/auth/login",{method:"POST",headers:{...headers,Origin:"https://other.invalid"},body:"{}"});
    assert.equal(rejected.status,403);
    assert.equal((await fetch(base+"/api/auth/logout",{method:"POST",headers:{...headers,cookie:renewedCookie}})).status,200);
    assert.equal((await (await fetch(base+"/api/auth/session",{headers:{...headers,cookie:renewedCookie}})).json() as {authenticated:boolean}).authenticated,false);
  } finally { await new Promise<void>(resolve => server.close(()=>resolve())); }
});
