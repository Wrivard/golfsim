import test from "node:test";
import assert from "node:assert/strict";
import { isStaffSessionExpired, readStaffBookingResponse, STAFF_SESSION_EXPIRED, StaffBookingError } from "./staff-booking-response";

test("expired staff authorization cannot be mistaken for a year or slot restriction", async () => {
  for (const body of ['{"ok":false,"message":"Non autorisé"}', "<html>Unauthorized</html>", ""]) {
    await assert.rejects(readStaffBookingResponse(new Response(body,{status:401}),"Fallback"),error=>{
      assert.equal(isStaffSessionExpired(error),true);
      assert.equal((error as Error).message,STAFF_SESSION_EXPIRED);
      return true;
    });
  }
  assert.equal(isStaffSessionExpired(new Error("Non autorisé")),false);
  assert.equal(isStaffSessionExpired(new StaffBookingError("Accès refusé",403)),false);
});

test("a genuine slot conflict is preserved without opening session recovery", async () => {
  await assert.rejects(readStaffBookingResponse(Response.json({ok:false,message:"Ce créneau est occupé."},{status:409}),"Fallback"),error=>{
    assert.equal((error as StaffBookingError).status,409);
    assert.equal((error as Error).message,"Ce créneau est occupé.");
    assert.equal(isStaffSessionExpired(error),false);
    return true;
  });
  for(const body of ["", "<html>Unavailable</html>", "null", "{}"]){
    await assert.rejects(readStaffBookingResponse(new Response(body,{status:200}),"Réessayez"),/Réessayez/);
  }
  const slots={ok:true,slots:[{bookingTime:"18:00"}],meta:{date:"2027-01-15"}};
  assert.deepEqual(await readStaffBookingResponse(Response.json(slots),"Fallback"),slots);
});
