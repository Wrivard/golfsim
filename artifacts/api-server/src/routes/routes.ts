import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { storage } from "../storage";
import { calendarScopedRoutes, markSourcePending } from "../calendar-source";
import { activeCalendarSource } from "../calendar-source";
import { createHash } from "node:crypto";
import { sendBookingEmails } from "../booking-emails";
import { recurrenceDates, seasonEnd } from "../recurrence";
import { seriesId, preserveSeries, deleteSeriesChunk } from "../series-deletion";
import { type Booking, type InsertBooking } from "@workspace/db/schema";
import { 
  createCalendarEvent, 
  updateCalendarEvent,
  deleteCalendarEvent, 
  getCalendarConnectionStatus,
  getGoogleAuthUrl,
  generateOAuthState,
  exchangeCodeForTokens,
  revokeGoogleAccess,
  getRedirectUri,
  listCalendars
  , syncCalendarToDatabase
} from "../googleCalendar";
import { 
  getOptimizedStartTimes, 
  type BookingRecord 
} from "../booking-logic";
import { getConfirmationBay } from "../confirmation-bay";
import { isStaffSlotAvailable, isWithinPublicBookingHours } from "../staff-booking";
import { bookingEditSchema, isEditedSlotAvailable } from "../booking-edit";
import { z } from "zod";
import { durationMinutes as parseDurationToMinutes, intervalsOverlap, MAX_OPERATING_HOUR, publicOccupancy, BOOKING_DURATION_VALUES, isOfferedDurationMinutes } from "@workspace/booking-domain";
import { bookingRequestSchema, staffBookingSchema } from "../booking-input";
import bcrypt from "bcrypt";
import { rateLimit, sanitizeBookingInput, sanitizeString, sanitizeEmail, sanitizePhone } from "../middleware/security";
import { registerContact } from "../contact";
import { publicBookingProtection, publicAvailabilityLimit, proofIssueLimit, sendBookingProof } from "../booking-protection";
import { registerCalendarJobs, runCalendarMaintenance } from "../calendar-jobs";
import { closureInput, getClosuresForDate, closureOccupancy, isClosed, listClosures, saveClosure, removeClosure } from "../availability-closures";
import { listContacts, csvContacts, withdrawConsent, withdrawContact, contactUnsubscribeLink } from "../email-contacts";
import { historicalContactPreview, importHistoricalContacts } from "../email-backfill";
import { isPastTorontoSlot } from "../calendar-time";
import { historyQuery, listBookingHistory, recordAuditFailure } from "../booking-audit";

declare module "express-session" {
  interface SessionData {
    adminId?: string;
    oauthState?: string;
  }
}

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});

const calendarSettingsSchema = z.object({
  syncEmail: z.string().email().optional().nullable(),
  calendarId: z.string().optional(),
});

function checkTimeOverlap(
  existingTime: string,
  existingDuration: string,
  newTime: string,
  newDuration: string
): boolean {
  const parseTime = (time: string) => {
    const [hours, minutes] = time.split(':').map(Number);
    return hours * 60 + minutes;
  };
  
  const getDurationMinutes = (duration: string) => {
    return parseDurationToMinutes(duration);
  };

  const existingStart = parseTime(existingTime);
  const existingEnd = existingStart + getDurationMinutes(existingDuration);
  const newStart = parseTime(newTime);
  const newEnd = newStart + getDurationMinutes(newDuration);

  return newStart < existingEnd && newEnd > existingStart;
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.session?.adminId) {
    return res.status(401).json({ ok: false, message: "Non autorisé" });
  }
  return next();
}

const loginRateLimiter = rateLimit({
  scope: "staff-login",
  windowMs: 15 * 60 * 1000,
  maxRequests: 5,
  message: 'Trop de tentatives de connexion. Veuillez réessayer dans 15 minutes.',
});

export async function registerRoutes(
  httpServer: Server,
  serverApp: Express
): Promise<Server> {
  const app = calendarScopedRoutes(serverApp);
  registerContact(app);
  registerCalendarJobs(app);

  // Existing Vercel databases must already have the business schedule.
  if (process.env.VERCEL !== "1") {
    await storage.initializeDefaultSchedule();
  }

  app.get("/api/schedule", async (_req: Request, res: Response) => {
    try {
      const schedule = await storage.getSchedule();
      return res.json({ ok: true, schedule });
    } catch (error) {
      console.error("Error fetching schedule:", error);
      return res.status(500).json({ ok: false, message: "Erreur" });
    }
  });

  app.get("/api/schedule/:date", async (req: Request, res: Response) => {
    try {
      const dateStr = String(req.params.date);
      const date = new Date(dateStr);
      const dayOfWeek = date.getUTCDay();
      const schedule = await storage.getScheduleForDay(dayOfWeek);
      if (!schedule) {
        return res.json({ ok: true, schedule: { openHour: 8, openMinute: 0, lastBookingHour: 22, lastBookingMinute: 0, closeHour: 23, closeMinute: 0 } });
      }
      return res.json({ ok: true, schedule });
    } catch (error) {
      console.error("Error fetching schedule for date:", error);
      return res.status(500).json({ ok: false, message: "Erreur" });
    }
  });

  app.put("/api/admin/schedule/:dayOfWeek", requireAdmin, async (req: Request, res: Response) => {
    try {
      const dayOfWeek = parseInt(String(req.params.dayOfWeek), 10);
      if (isNaN(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
        return res.status(400).json({ ok: false, message: "Jour invalide" });
      }
      const { openHour, openMinute, lastBookingHour, lastBookingMinute, closeHour, closeMinute } = req.body;

      const validHour = (value: unknown, max: number) =>
        Number.isInteger(value) && Number(value) >= 0 && Number(value) <= max;
      const validMinute = (value: unknown) => value === 0 || value === 30;
      const validOperatingTime = (hour: unknown, minute: unknown) =>
        validHour(hour, MAX_OPERATING_HOUR) && validMinute(minute)
        && (Number(hour) < MAX_OPERATING_HOUR || minute === 0);
      if (!validHour(openHour, 23) || !validMinute(openMinute)
        || !validOperatingTime(lastBookingHour, lastBookingMinute)
        || !validOperatingTime(closeHour, closeMinute)) {
        return res.status(400).json({ ok: false, message: "Les heures de dernière réservation et de fermeture ne peuvent pas dépasser 02 h 00 (+1j)." });
      }
      
      const openTotal = openHour * 60 + (openMinute || 0);
      const lastBookingTotal = lastBookingHour * 60 + (lastBookingMinute || 0);
      const closeTotal = closeHour * 60 + (closeMinute || 0);
      
      if (openTotal >= lastBookingTotal) {
        return res.status(400).json({ ok: false, message: "L'heure d'ouverture doit être avant la dernière réservation" });
      }
      if (lastBookingTotal > closeTotal) {
        return res.status(400).json({ ok: false, message: "La dernière heure de départ ne peut pas dépasser la fermeture." });
      }

      const schedule = await storage.updateScheduleForDay(dayOfWeek, {
        openHour, openMinute, lastBookingHour, lastBookingMinute, closeHour, closeMinute
      });
      return res.json({ ok: true, schedule });
    } catch (error) {
      console.error("Error updating schedule:", error);
      return res.status(500).json({ ok: false, message: "Erreur lors de la mise à jour" });
    }
  });

  app.post("/api/auth/login", loginRateLimiter, async (req: Request, res: Response) => {
    try {
      const { username, password } = loginSchema.parse(req.body);
      
      const admin = await storage.getAdminByUsername(username);
      if (!admin) {
        return res.status(401).json({ ok: false, message: "Identifiants invalides" });
      }

      const validPassword = await bcrypt.compare(password, admin.passwordHash);
      if (!validPassword) {
        return res.status(401).json({ ok: false, message: "Identifiants invalides" });
      }

      await new Promise<void>((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
      req.session.adminId = admin.id;
      await new Promise<void>((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
      
      return res.json({ 
        ok: true, 
        admin: { id: admin.id, username: admin.username, role: admin.role } 
      });
    } catch (error) {
      console.error("Login error:", error);
      return res.status(500).json({ ok: false, message: "Erreur de connexion" });
    }
  });

  app.post("/api/auth/logout", (req: Request, res: Response) => {
    req.session.destroy((err) => {
      if (err) {
        return res.status(500).json({ ok: false, message: "Erreur de déconnexion" });
      }
      res.clearCookie("gsim.sid");
      return res.json({ ok: true });
    });
  });

  app.get("/api/auth/session", async (req: Request, res: Response) => {
    if (!req.session?.adminId) {
      return res.json({ ok: true, authenticated: false });
    }

    const admin = await storage.getAdminById(req.session.adminId);
    if (!admin) {
      return res.json({ ok: true, authenticated: false });
    }

    return res.json({ 
      ok: true, 
      authenticated: true,
      admin: { id: admin.id, username: admin.username, role: admin.role }
    });
  });

  app.get("/api/settings/debug-mode", async (_req: Request, res: Response) => {
    try {
      const settings = await storage.getCalendarSettings();
      return res.json({ debugMode: settings?.debugMode ?? false });
    } catch {
      return res.json({ debugMode: false });
    }
  });

  app.put("/api/admin/debug-mode", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { debugMode } = req.body;
      await storage.updateCalendarSettings({ debugMode: !!debugMode });
      return res.json({ ok: true, debugMode: !!debugMode });
    } catch (error) {
      console.error("Error toggling debug mode:", error);
      return res.status(500).json({ ok: false, message: "Erreur" });
    }
  });

  app.get("/api/admin/calendar-settings", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const settings = await storage.getCalendarSettings();
      return res.json({ ok: true, settings: settings || { syncEmail: null, calendarId: "primary", debugMode: false } });
    } catch (error) {
      console.error("Error fetching calendar settings:", error);
      return res.status(500).json({ ok: false, message: "Erreur lors de la récupération des paramètres" });
    }
  });

  app.put("/api/admin/calendar-settings", requireAdmin, async (req: Request, res: Response) => {
    try {
      const validated = calendarSettingsSchema.parse(req.body);
      if (validated.calendarId) {
        const available = await listCalendars();
        if (!available.some(c => c.id === validated.calendarId || (validated.calendarId === "primary" && c.primary))) {
          return res.status(400).json({ ok: false, message: "Choisissez un calendrier accessible en écriture." });
        }
      }
      const settings = await storage.changeCalendar(validated);
      if (validated.calendarId) {
        await markSourcePending();
        try { await syncCalendarToDatabase(); }
        catch { console.warn("Calendar selected but initial synchronization failed; bookings remain blocked."); }
      }
      return res.json({ ok: true, settings });
    } catch (error) {
      console.error("Error updating calendar settings:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ ok: false, message: "Données invalides" });
      }
      return res.status(500).json({ ok: false, message: "Erreur lors de la mise à jour" });
    }
  });

  app.get("/api/admin/bookings", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const bookings = await storage.getAllBookings();
      return res.json({ ok: true, bookings });
    } catch (error) {
      console.error("Error fetching bookings:", error);
      return res.status(500).json({ ok: false, message: "Erreur lors de la récupération des réservations" });
    }
  });

  app.get("/api/admin/booking-history", requireAdmin, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const input = historyQuery.safeParse(req.query);
    if (!input.success) return res.status(400).json({ ok: false, message: "Filtres d’historique invalides." });
    try { return res.json(await listBookingHistory(input.data)); }
    catch {
      return res.status(503).json({ ok: false, message: "Historique indisponible. Vérifiez son activation et la connexion à la base." });
    }
  });

  app.get("/api/admin/email-contacts", requireAdmin, async (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try { return res.json({ ok: true, contacts: await listContacts() }); }
    catch { return res.status(503).json({ ok: false, message: "Banque de courriels indisponible." }); }
  });
  app.get("/api/admin/email-contacts/export", requireAdmin, async (req: Request, res: Response) => {
    if (req.query.marketingOnly !== undefined && !["true", "false"].includes(String(req.query.marketingOnly)))
      return res.status(400).json({ ok: false, message: "Filtre invalide." });
    try {
      const marketing = req.query.marketingOnly === "true";
      res.type("text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${marketing ? "contacts-marketing" : "contacts-complets"}.csv"`);
      res.setHeader("Cache-Control", "no-store");
      return res.send(csvContacts(await listContacts(), marketing));
    } catch { return res.status(503).json({ ok: false, message: "Export indisponible." }); }
  });
  app.post("/api/admin/email-contacts/withdrawal", requireAdmin, async (req: Request, res: Response) => {
    const input = z.object({
      email: z.string().trim().email(), reason: z.string().trim().min(5).max(500),
    }).strict().safeParse(req.body);
    if (!input.success) return res.status(400).json({ ok: false, message: "Courriel et motif requis." });
    try {
      const found = await withdrawContact(input.data.email,
        `Demande reçue par le personnel : ${input.data.reason}`, `personnel:${req.session.adminId}`);
      if (!found) return res.status(404).json({ ok: false, message: "Contact introuvable." });
      return res.json({ ok: true });
    } catch {
      console.error("Staff consent withdrawal failed.");
      return res.status(503).json({ ok: false, message: "Retrait non enregistré. Réessayez." });
    }
  });
  app.get("/api/admin/email-contacts/backfill-preview", requireAdmin, async (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try { return res.json({ ok: true, ...(await historicalContactPreview()).summary }); }
    catch {
      console.error("Historical contact verification failed.");
      return res.status(503).json({ ok: false, message: "Impossible de vérifier la provenance dans le calendrier connecté. Aucun import effectué." });
    }
  });
  app.post("/api/admin/email-contacts/backfill", requireAdmin, async (req: Request, res: Response) => {
    const input = z.object({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true) }).strict().safeParse(req.body);
    if (!input.success) return res.status(400).json({ ok: false, message: "Prévisualisation et confirmation explicite requises." });
    try {
      const preview = await historicalContactPreview();
      if (preview.summary.fingerprint !== input.data.fingerprint)
        return res.status(409).json({ ok: false, message: "Les réservations ou le calendrier ont changé. Analysez de nouveau avant de confirmer." });
      const imported = await importHistoricalContacts(preview.eligible);
      return res.json({ ok: true, imported });
    } catch {
      console.error("Historical contact import failed.");
      return res.status(503).json({ ok: false, message: "Import non enregistré. Aucun consentement n’est présumé." });
    }
  });
  const unsubscribeLimiter = rateLimit({
    scope: "unsubscribe", windowMs: 60000, maxRequests: 20, message: "Réessayez dans une minute.",
  });
  app.post("/api/marketing/unsubscribe", unsubscribeLimiter, async (req: Request, res: Response) => {
    const token = z.string().min(20).max(1024).safeParse(req.body?.token);
    if (!token.success) return res.status(400).json({ ok: false, message: "Lien invalide." });
    try {
      if (!await withdrawConsent(token.data)) return res.status(400).json({ ok: false, message: "Lien invalide ou ancien." });
      return res.json({ ok: true });
    } catch { return res.status(503).json({ ok: false, message: "Désinscription temporairement indisponible." }); }
  });

  app.get("/api/closures", async (_req: Request, res: Response) => {
    try {
      const closures = (await listClosures()).map(c => ({
        id: c.id, kind: c.kind, startDate: c.startDate, endDate: c.endDate,
        startMinute: c.startMinute, endMinute: c.endMinute, bayIds: c.bayIds,
        title: c.kind === "physical" ? "Fermeture" : "Réservations en ligne suspendues",
      }));
      return res.json({ ok: true, closures });
    } catch {
      return res.status(503).json({ ok: false, message: "Fermetures indisponibles." });
    }
  });

  app.get("/api/admin/closures", requireAdmin, async (_req: Request, res: Response) => {
    try { return res.json({ ok: true, closures: await listClosures() }); }
    catch { return res.status(503).json({ ok: false, message: "Fermetures indisponibles." }); }
  });
  const closureMutation = async (req: Request, res: Response, id?: string) => {
    const input = closureInput.safeParse(req.body);
    if (!input.success) return res.status(400).json({ ok: false, message: "Période ou baies invalides." });
    try {
      const result = await saveClosure(input.data, id);
      if ("missing" in result) return res.status(404).json({ ok: false, message: "Fermeture introuvable." });
      if ("conflicts" in result) return res.status(409).json({
        ok: false, message: "Des réservations confirmées occupent cette période. Modifiez-les ou annulez-les explicitement avant de fermer.",
        conflicts: result.conflicts,
      });
      return res.status(id ? 200 : 201).json({ ok: true, closure: result.closure });
    } catch (error) {
      console.error("Closure save failed:", error);
      return res.status(503).json({ ok: false, message: "Impossible de sauvegarder la fermeture." });
    }
  };
  app.post("/api/admin/closures", requireAdmin, (req: Request, res: Response) => closureMutation(req, res));
  app.put("/api/admin/closures/:id", requireAdmin, (req: Request, res: Response) => closureMutation(req, res, String(req.params.id)));
  app.delete("/api/admin/closures/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      if (!await removeClosure(String(req.params.id))) return res.status(404).json({ ok: false, message: "Fermeture introuvable." });
      return res.json({ ok: true });
    } catch { return res.status(503).json({ ok: false, message: "Impossible de rouvrir cette période." }); }
  });

  app.post("/api/admin/bookings/recurrence-preview", requireAdmin, async (req: Request, res: Response) => {
    try {
      const rule = z.object({start:z.string(),end:z.string(),days:z.array(z.number()),interval:z.number().int().min(1).max(4)}).parse(req.body);
      if (rule.end !== seasonEnd(rule.start))
        return res.status(400).json({ok:false,message:"Les nouvelles ligues doivent se terminer le 30 avril de la saison."});
      const dates = recurrenceDates(rule.start,rule.end,rule.days,rule.interval);
      const input = staffBookingSchema.parse({...req.body,date:dates[0]});
      const sync = await syncCalendarToDatabase(new Date(rule.end));
      if (sync.errors) return res.status(503).json({ok:false,message:"Synchronisation incomplète. Aucun créneau ne peut être confirmé."});
      const conflicts:string[]=[];
      // Include neighbouring real calendar dates, just like single staff creation.
      const periodBookings=await storage.getBookingsByDateRange(
        new Date(Date.parse(rule.start)-86400000), new Date(Date.parse(rule.end)+3*86400000));
      const schedules=new Map<number,Awaited<ReturnType<typeof storage.getScheduleForDay>>>();
      for (const day of dates) {
        const date=new Date(day);
        if (!schedules.has(date.getUTCDay())) schedules.set(date.getUTCDay(),await storage.getScheduleForDay(date.getUTCDay()));
        const schedule=schedules.get(date.getUTCDay());
        const nextDay=new Date(Date.parse(day)+86400000).toISOString().slice(0,10);
        const closures=[...new Map(
          [...await getClosuresForDate(day),...await getClosuresForDate(nextDay)]
            .map(closure=>[closure.id,closure])
        ).values()];
        if (!isStaffSlotAvailable(date,input.time,parseDurationToMinutes(input.duration),input.bayType,
          [...formatBookingsForLogic(periodBookings,day),
            ...closureOccupancy(closures, day, "staff"),
            ...closureOccupancy(closures, nextDay, "staff")],schedule || undefined)) conflicts.push(day);
      }
      const source=createHash("sha256").update(await activeCalendarSource()).digest("hex");
      return res.json({ok:true,dates,conflicts,source});
    } catch {
      return res.status(400).json({ok:false,message:"Vérification impossible. Vérifiez la période (maximum un an / 104 séances), les jours, les coordonnées et la connexion Google."});
    }
  });

  app.post("/api/admin/bookings", requireAdmin, async (req: Request, res: Response) => {
    const parsed = staffBookingSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, message: "Données de réservation invalides.", errors: parsed.error.errors });
    }
    const input = parsed.data;
    const date = new Date(`${input.date}T00:00:00.000Z`);
    const durationMinutes = parseDurationToMinutes(input.duration);
    if (!isWithinPublicBookingHours(input.time, durationMinutes)) {
      return res.status(400).json({ ok: false, message: "Heure ou durée de réservation invalide." });
    }
    try {
      let seriesMarker="";
      if (req.body.seriesId !== undefined) {
        const series=z.object({seriesId:z.string().uuid(),source:z.string().regex(/^[a-f0-9]{64}$/),
          start:z.string(),end:z.string()}).safeParse(req.body);
        if (!series.success) return res.status(400).json({ok:false,message:"Référence de série invalide."});
        if (series.data.end !== seasonEnd(series.data.start) ||
          input.date < series.data.start || input.date > series.data.end)
          return res.status(400).json({ok:false,message:"Séance en dehors de la saison du 30 avril."});
        const source=createHash("sha256").update(await activeCalendarSource()).digest("hex");
        if (series.data.source!==source) return res.status(409).json({ok:false,message:"Le calendrier connecté a changé. Arrêtez cette série et vérifiez la connexion."});
        seriesMarker=`[Série ${series.data.seriesId} / ${input.date}]`;
        const previous=(await storage.getBookingsByDateRange(date,new Date(+date+86400000-1))).find(b=>b.notes?.includes(seriesMarker));
        if (previous) {
          if (!previous.calendarEventId) return res.status(409).json({ok:false,message:"Séance déjà en cours de sauvegarde. Vérifiez-la avant de continuer."});
          return res.json({ok:true,booking:previous});
        }
      }
      const daySchedule = await storage.getScheduleForDay(date.getUTCDay());
      const nextServiceDate = new Date(`${input.date}T00:00:00.000Z`);
      nextServiceDate.setUTCDate(nextServiceDate.getUTCDate() + 1);
      const nextServiceDateStr = nextServiceDate.toISOString().slice(0, 10);
      const closures = [...new Map(
        [...await getClosuresForDate(input.date), ...await getClosuresForDate(nextServiceDateStr)]
          .map(closure => [closure.id, closure])
      ).values()];
      const schedule = daySchedule ? {
        openHour: daySchedule.openHour, openMinute: daySchedule.openMinute,
        lastBookingHour: daySchedule.lastBookingHour, lastBookingMinute: daySchedule.lastBookingMinute,
        closeHour: daySchedule.closeHour, closeMinute: daySchedule.closeMinute,
      } : undefined;
      const bookingData: InsertBooking = {
        name: sanitizeString(input.name),
        email: input.email ? sanitizeEmail(input.email) : "",
        phone: input.phone ? sanitizePhone(input.phone) : null,
        date,
        time: input.time,
        duration: input.duration,
        bayType: input.bayType,
        players: input.players,
        notes: [input.notes ? sanitizeString(input.notes) : "",seriesMarker].filter(Boolean).join("\n") || null,
      };
      const { booking, conflict } = await storage.createBookingWithConflictCheck(
        bookingData,
        existing => !isStaffSlotAvailable(
          date, input.time, durationMinutes, input.bayType,
            [...formatBookingsForLogic(existing, input.date),
              ...closureOccupancy(closures, input.date, "staff"),
              ...closureOccupancy(closures, nextServiceDateStr, "staff")], schedule,
        ),
      );
      if (conflict || !booking) {
        return res.status(409).json({ ok: false, message: "Ce créneau n'est pas disponible pour cette baie et cet horaire." });
      }
      try {
        const calendarEventId = await createCalendarEvent({ ...bookingData, id: booking.id });
        if (!calendarEventId) {
          console.error("Google Calendar returned no event ID for staff booking");
          await storage.deleteBooking(booking.id);
          return res.status(500).json({ ok: false, message: "L'événement calendrier n'a pas été confirmé. Réservation annulée." });
        }
        try {
          await storage.updateBookingCalendarEventId(booking.id, calendarEventId,
            { source: "personnel", granted: false });
        } catch (error) {
          console.error("Failed to save staff booking calendar event ID:", error);
          try { await deleteCalendarEvent(calendarEventId); } catch (deleteError) {
            console.error("Failed to delete orphaned calendar event:", deleteError);
          }
          await storage.deleteBooking(booking.id);
          return res.status(500).json({ ok: false, message: "Erreur lors de la sauvegarde. Veuillez réessayer." });
        }
        return res.status(201).json({ ok: true, booking: { ...booking, calendarEventId } });
      } catch (error) {
        console.error("Failed to create staff booking calendar event:", error);
        await storage.deleteBooking(booking.id);
        return res.status(500).json({ ok: false, message: "Erreur lors de la création de l'événement calendrier. Veuillez réessayer." });
      }
    } catch (error) {
      console.error("Staff booking error:", error);
      return res.status(500).json({ ok: false, message: "Erreur lors de la réservation." });
    }
  });

  app.put("/api/admin/bookings/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const existing = await storage.getBooking(id);
      if (!existing) {
        return res.status(404).json({ ok: false, message: "Réservation non trouvée" });
      }

      const parsed = bookingEditSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ ok:false, message:"Données de modification invalides." });
      const { name, email, phone, date, time, duration, bayType, players, notes } = parsed.data;
      const updates: Record<string, any> = {};
      if (date !== undefined) updates.date = new Date(`${date}T00:00:00.000Z`);

      if (name !== undefined) {
        const sanitized = sanitizeString(name);
        if (!sanitized) return res.status(400).json({ ok: false, message: "Nom requis" });
        updates.name = sanitized;
      }
      if (email !== undefined) {
        updates.email = email ? sanitizeEmail(email) : "";
      }
      if (phone !== undefined) {
        updates.phone = phone ? sanitizePhone(phone) : null;
      }
      if (time !== undefined) {
        const t = String(time).slice(0, 5);
        if (!/^\d{2}:\d{2}$/.test(t)) return res.status(400).json({ ok: false, message: "Format d'heure invalide" });
        updates.time = t;
      }
      if (duration !== undefined) {
        if (!(BOOKING_DURATION_VALUES as readonly string[]).includes(duration)) return res.status(400).json({ ok: false, message: "Durée invalide" });
        updates.duration = duration;
      }
      if (bayType !== undefined) {
        if (!["1", "2", "3", "4"].includes(String(bayType))) return res.status(400).json({ ok: false, message: "Baie invalide" });
        updates.bayType = String(bayType);
      }
      if (players !== undefined) {
        const p = Number(players);
        if (isNaN(p) || p < 1 || p > 4) return res.status(400).json({ ok: false, message: "Nombre de joueurs invalide" });
        updates.players = p;
      }
      if (notes !== undefined) {
        updates.notes = preserveSeries(notes ? sanitizeString(notes) : null, existing.notes);
      }

      const targetDate = updates.date || existing.date;
      const dateStr = targetDate.toISOString().slice(0,10);
      const daySchedule = await storage.getScheduleForDay(targetDate.getUTCDay());
      const nextDate = new Date(`${dateStr}T00:00:00.000Z`);
      nextDate.setUTCDate(nextDate.getUTCDate() + 1);
      const nextDateStr = nextDate.toISOString().slice(0, 10);
      const closures = [...new Map(
        [...await getClosuresForDate(dateStr), ...await getClosuresForDate(nextDateStr)]
          .map(closure => [closure.id, closure])
      ).values()];
      let calendarChanged = false;
      let createdEventId: string | null = null;
      let previous: Booking | undefined;
      try {
        const result = await storage.updateBookingWithConflictCheck(id,updates,
          (others,current) => {
            const next = {...current,...updates};
            // Correcting a name/email must not requalify an existing slot through
            // today's optimizer/schedule. Only occupancy changes need validation.
            const slotChanged = next.date.toISOString().slice(0,10) !== current.date.toISOString().slice(0,10) ||
              next.time !== current.time || next.duration !== current.duration || next.bayType !== current.bayType;
            if (!slotChanged) return false;
            return !isEditedSlotAvailable(id,targetDate,next.time,parseDurationToMinutes(next.duration),next.bayType,
               [...formatBookingsForLogic(others,dateStr),
                 ...closureOccupancy(closures,dateStr,"staff"),
                 ...closureOccupancy(closures,nextDateStr,"staff")],daySchedule || undefined);
          },
          async (next,current) => {
            previous = current;
            if (current.calendarEventId) {
              await updateCalendarEvent(current.calendarEventId,next);
              calendarChanged = true;
            } else {
              createdEventId = await createCalendarEvent(next);
              if (!createdEventId) throw new Error("Calendar event missing.");
              updates.calendarEventId = createdEventId;
            }
          });
        if (result.conflict) return res.status(409).json({ok:false,message:"Ce créneau n’est pas disponible. Choisissez une autre date, heure ou baie."});
        if (!result.booking) return res.status(404).json({ok:false,message:"Réservation non trouvée"});
        return res.json({ ok: true, booking: result.booking });
      } catch (error) {
        if (createdEventId) {
          try { await deleteCalendarEvent(createdEventId); } catch { console.error("Calendar cleanup failed after booking edit."); }
        }
        if (calendarChanged && previous?.calendarEventId) {
          try { await updateCalendarEvent(previous.calendarEventId,previous); }
          catch { console.error("Calendar restoration failed after booking edit; manual reconciliation required."); }
        }
        throw error;
      }
    } catch (error: any) {
      console.error("Error updating booking:", error);
      return res.status(500).json({ ok: false, message: "Modification non enregistrée. Vérifiez la connexion Calendar ou prévenez le responsable." });
    }
  });

  app.get("/api/admin/booking-series/:seriesId", requireAdmin, async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.seriesId).success) return res.status(400).json({message:"Série invalide."});
    try {
      const bookings = (await storage.getAllBookings()).filter(b => seriesId(b.notes) === String(req.params.seriesId).toLowerCase());
      return res.json({source:createHash("sha256").update(await activeCalendarSource()).digest("hex"),reservations:bookings.map(b=>({id:b.id,date:b.date.toISOString().slice(0,10),time:b.time,bayType:b.bayType})).sort((a,b)=>a.date.localeCompare(b.date))});
    } catch { return res.status(503).json({message:"Impossible de consulter cette série. Vérifiez la connexion Calendar."}); }
  });

  app.delete("/api/admin/booking-series/:seriesId", requireAdmin, async (req, res) => {
    const input = z.object({source:z.string().regex(/^[a-f0-9]{64}$/),ids:z.array(z.string().uuid()).min(1).max(8)}).strict().safeParse(req.body);
    if (!input.success || !z.string().uuid().safeParse(req.params.seriesId).success) return res.status(400).json({message:"Demande de suppression invalide."});
    try {
      if (input.data.source !== createHash("sha256").update(await activeCalendarSource()).digest("hex")) return res.status(409).json({message:"Le calendrier connecté a changé. Fermez cette fenêtre et vérifiez la connexion."});
      const all = await storage.getAllBookings();
      const requested = all.filter(b=>input.data.ids.includes(b.id));
      if (requested.some(b=>seriesId(b.notes)!==String(req.params.seriesId).toLowerCase())) return res.status(409).json({message:"Une réservation ne fait pas partie de cette série."});
      const result = await deleteSeriesChunk(requested, deleteCalendarEvent, id=>storage.deleteBooking(id));
      if (!result.complete) {
        const remaining = requested.find(b => !result.deletedIds.includes(b.id));
        await recordAuditFailure(remaining?.id ?? null, "Suppression de série interrompue", remaining);
      }
      // Already absent IDs are idempotently complete; never touch another source.
      const absent = input.data.ids.filter(id=>!all.some(b=>b.id===id));
      return res.json({...result,deletedIds:[...result.deletedIds,...absent]});
    } catch { return res.status(503).json({message:"Suppression interrompue. Les séances restantes sont conservées ; réessayez après avoir vérifié Calendar."}); }
  });

  app.delete("/api/admin/bookings/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      
      const bookings = await storage.getAllBookings();
      const booking = bookings.find(b => b.id === id);
      
      if (!booking) {
        return res.status(404).json({ ok: false, message: "Réservation non trouvée" });
      }
      
      if (booking.calendarEventId) {
        try {
          await deleteCalendarEvent(booking.calendarEventId);
        } catch (calendarError) {
          const failure = calendarError as { code?: unknown; response?: { status?: number } };
          if (![404, 410].includes(Number(failure.response?.status ?? failure.code))) {
            return res.status(503).json({
              ok: false,
              message: "La suppression n’a pas été confirmée par Google. La réservation est conservée ; vérifiez le calendrier avant de réessayer.",
            });
          }
        }
      }
      
      await storage.deleteBooking(id);
      
      return res.json({ ok: true, message: "Réservation supprimée" });
    } catch (error) {
      console.error("Error deleting booking:", error);
      return res.status(500).json({ ok: false, message: "Erreur lors de la suppression" });
    }
  });

  app.get("/api/admin/calendar-connection", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const status = await getCalendarConnectionStatus();
      return res.json({ ok: true, ...status });
    } catch (error) {
      console.error("Error fetching calendar connection status:", error);
      return res.json({ ok: true, connected: false, configured: false });
    }
  });

  app.get("/api/admin/calendars", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const calendars = await listCalendars();
      return res.json({ ok: true, calendars });
    } catch (error: any) {
      console.error("Error listing calendars:", error);
      return res.status(500).json({ 
        ok: false, 
        message: error.message || "Erreur lors de la récupération des calendriers" 
      });
    }
  });

  app.get("/api/admin/oauth/google/url", requireAdmin, async (req: Request, res: Response) => {
    try {
      const redirectUri = getRedirectUri(req);
      const state = generateOAuthState();
      
      req.session.oauthState = state;
      
      const authUrl = getGoogleAuthUrl(redirectUri, state);
      return res.json({ ok: true, authUrl });
    } catch (error: any) {
      console.error("Error generating OAuth URL:", error);
      return res.status(500).json({ 
        ok: false, 
        message: error.message || "Erreur lors de la génération de l'URL d'autorisation" 
      });
    }
  });

  app.get("/oauth/google/callback", async (req: Request, res: Response) => {
    try {
      const { code, state, error: oauthError } = req.query;
      
      if (oauthError) {
        console.error("OAuth error:", oauthError);
        return res.redirect("/admin?oauth=error&message=" + encodeURIComponent(String(oauthError)));
      }
      
      if (!code || typeof code !== "string") {
        return res.redirect("/admin?oauth=error&message=missing_code");
      }
      
      if (!state || state !== req.session.oauthState) {
        return res.redirect("/admin?oauth=error&message=invalid_state");
      }
      
      delete req.session.oauthState;
      
      const redirectUri = getRedirectUri(req);
      const result = await exchangeCodeForTokens(code, redirectUri);
      try { await syncCalendarToDatabase(); }
      catch { console.warn("Google connected but initial synchronization failed; bookings remain blocked."); }
      
      return res.redirect("/admin?oauth=success&email=" + encodeURIComponent(result.email || ""));
    } catch (error: any) {
      console.error("OAuth callback error:", error);
      return res.redirect("/admin?oauth=error&message=" + encodeURIComponent(error.message || "unknown_error"));
    }
  });

  app.post("/api/admin/oauth/google/revoke", requireAdmin, async (_req: Request, res: Response) => {
    try {
      await revokeGoogleAccess();
      return res.json({ ok: true });
    } catch (error: any) {
      console.error("Error revoking Google access:", error);
      return res.status(500).json({ 
        ok: false, 
        message: error.message || "Erreur lors de la révocation" 
      });
    }
  });

  app.post("/api/admin/calendar/sync", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const result = await runCalendarMaintenance();
      if (!result) return res.status(409).json({ ok: false, message: "Une synchronisation est déjà en cours." });
      if (result.errors) return res.status(503).json({ ok: false, message: "La synchronisation est partielle. Prévenir le responsable.", ...result });
      return res.json({ ok: true, ...result });
    } catch (error: any) {
      console.error("Error syncing calendar:", error);
      return res.status(500).json({ 
        ok: false, 
        message: error.message || "Erreur lors de la synchronisation du calendrier" 
      });
    }
  });

  const BAY_NUMBERS = ["1", "2", "3", "4"];
  const MIN_DURATION_HOURS = 1;
  
  
  function parseTimeToMinutes(time: string): number {
    const [hours, minutes] = time.split(':').map(Number);
    return hours * 60 + (minutes || 0);
  }

  function actualCalendarSlot(dateStr: string, time: string): { date: string; time: string } {
    const [hours, minutes] = time.split(":").map(Number);
    const actual = new Date(`${dateStr}T00:00:00.000Z`);
    actual.setUTCHours(hours, minutes || 0, 0, 0);
    return {
      date: actual.toISOString().slice(0, 10),
      time: `${String(actual.getUTCHours()).padStart(2, "0")}:${String(actual.getUTCMinutes()).padStart(2, "0")}`,
    };
  }

  function getBayOccupancy(bookings: Booking[], targetDate: Date): Map<string, Set<number>> {
    const bayOccupancy = new Map<string, Set<number>>();
    
    for (const bay of BAY_NUMBERS) {
      bayOccupancy.set(bay, new Set<number>());
    }
    
    const targetDay = new Date(targetDate);
    targetDay.setUTCHours(0, 0, 0, 0);
    
    for (const booking of bookings) {
      const bookingDateStr = new Date(booking.date).toISOString().split('T')[0];
      
      const bay = booking.bayType;
      if (!BAY_NUMBERS.includes(bay)) continue;
      
      const bookingStart = new Date(`${bookingDateStr}T00:00:00.000Z`);
      const [hours, minutes] = booking.time.split(":").map(Number);
      bookingStart.setUTCHours(hours, minutes || 0, 0, 0);
      const startMinutes = Math.round((bookingStart.getTime() - targetDay.getTime()) / 60_000);
      const durationMinutes = parseDurationToMinutes(booking.duration);
      const endMinutes = startMinutes + durationMinutes;
      if (endMinutes <= 0 || startMinutes >= 3 * 24 * 60) continue;
      
      const occupiedSlots = bayOccupancy.get(bay) || new Set<number>();
      for (let m = Math.max(0, startMinutes); m < endMinutes; m += 30) {
        occupiedSlots.add(m);
      }
      bayOccupancy.set(bay, occupiedSlots);
    }
    
    return bayOccupancy;
  }

  function getAvailableSlots(
    bayOccupancy: Map<string, Set<number>>,
    durationHours: number,
    schedule: { openHour: number; openMinute: number; lastBookingHour: number; lastBookingMinute: number; closeHour: number; closeMinute: number },
  ): Array<{ time: string; availableBays: string[] }> {
    const slots: Array<{ time: string; availableBays: string[] }> = [];
    
    const durationMinutes = Math.round(durationHours * 60);
    const openMinutes = schedule.openHour * 60 + schedule.openMinute;
    const lastBookingMinutes = schedule.lastBookingHour * 60 + schedule.lastBookingMinute;
    const closeMinutes = schedule.closeHour * 60 + schedule.closeMinute;
    
    for (let minutes = openMinutes; minutes <= lastBookingMinutes && minutes + durationMinutes <= closeMinutes; minutes += 30) {
      const availableBays: string[] = [];
      
      for (const bay of BAY_NUMBERS) {
        const occupiedSlots = bayOccupancy.get(bay) || new Set<number>();
        let bayAvailable = true;
        
        for (let m = minutes; m < minutes + durationMinutes; m += 30) {
          if (occupiedSlots.has(m)) {
            bayAvailable = false;
            break;
          }
        }
        
        if (bayAvailable) {
          availableBays.push(bay);
        }
      }
      
      if (availableBays.length > 0) {
        const hours = Math.floor(minutes / 60);
        const mins = minutes % 60;
        const timeStr = hours.toString().padStart(2, '0') + ':' + mins.toString().padStart(2, '0');
        slots.push({ time: timeStr, availableBays });
      }
    }
    
    return slots;
  }

  app.get("/api/availability/bookings", publicAvailabilityLimit, async (req: Request, res: Response) => {
    try {
      const { date } = req.query;
      
      if (!date || typeof date !== 'string') {
        return res.status(400).json({ ok: false, message: "Le paramètre date est requis" });
      }
      
      const targetDate = new Date(date);
      targetDate.setHours(0, 0, 0, 0);
      
      const endDate = new Date(date);
      endDate.setHours(23, 59, 59, 999);
      
      const dayBookings = await storage.getBookingsByDateRange(targetDate, endDate);
      
      const requestedDate = date as string;
      
      const formattedBookings = dayBookings.map(booking => {
        const [hours, minutes] = booking.time.split(':').map(Number);
        const durationMinutes = parseDurationToMinutes(booking.duration);
        
        const startHour = String(hours).padStart(2, '0');
        const startMin = String(minutes || 0).padStart(2, '0');
        const endTotalMinutes = hours * 60 + (minutes || 0) + durationMinutes;
        const endHour = String(Math.floor(endTotalMinutes / 60)).padStart(2, '0');
        const endMin = String(endTotalMinutes % 60).padStart(2, '0');
        
        return {
          id: booking.id,
          simulatorId: booking.bayType,
          startTime: `${requestedDate}T${startHour}:${startMin}:00`,
          endTime: `${requestedDate}T${endHour}:${endMin}:00`,
          customerName: booking.name,
        };
      });
      
      return res.json({ ok: true, bookings: publicOccupancy(formattedBookings) });
    } catch (error) {
      console.error("Error fetching day bookings:", error);
      return res.status(500).json({ ok: false, message: "Erreur lors de la récupération des réservations" });
    }
  });

  function formatBookingsForLogic(dayBookings: Booking[], dateStr: string): BookingRecord[] {
    return dayBookings.map(booking => {
      const [hours, minutes] = booking.time.split(':').map(Number);
      const durationMinutes = parseDurationToMinutes(booking.duration);
      const storedDate = booking.date
        ? new Date(booking.date).toISOString().slice(0, 10)
        : dateStr;
      const start = new Date(`${storedDate}T00:00:00.000Z`);
      start.setUTCHours(hours, minutes || 0, 0, 0);
      const end = new Date(start.getTime() + durationMinutes * 60_000);

      return {
        id: booking.id,
        simulatorId: booking.bayType,
        startTime: start.toISOString(),
        endTime: end.toISOString(),
        customerName: booking.name,
      };
    });
  }

  const optimizedAvailability = async (req: Request, res: Response) => {
    try {
      const { date, duration } = req.query;

      if (!date || typeof date !== 'string') {
        return res.status(400).json({ ok: false, message: "Le paramètre date est requis" });
      }

      if (!duration || typeof duration !== 'string') {
        return res.status(400).json({ ok: false, message: "Le paramètre duration est requis (en minutes)" });
      }

      const durationMinutes = Number(duration);
      if (!isOfferedDurationMinutes(durationMinutes)) {
        return res.status(400).json({ ok: false, message: "Choisissez 30 min, 1 h, 1 h 30, 2 h, 2 h 30, 3 h, 3 h 30, 4 h ou 5 h." });
      }

      const targetDate = new Date(`${date}T00:00:00.000Z`);
      const bookingsStart = new Date(targetDate);
      bookingsStart.setUTCDate(bookingsStart.getUTCDate() - 1);
      const bookingsEnd = new Date(targetDate);
      bookingsEnd.setUTCDate(bookingsEnd.getUTCDate() + 3);

      const dayBookings = await storage.getBookingsByDateRange(bookingsStart, bookingsEnd);
      const formattedBookings = formatBookingsForLogic(dayBookings, date);
      const nextDate = new Date(targetDate);
      nextDate.setUTCDate(nextDate.getUTCDate() + 1);
      const nextDateStr = nextDate.toISOString().slice(0, 10);
      const closures = [...new Map(
        [...await getClosuresForDate(date), ...await getClosuresForDate(nextDateStr)]
          .map(closure => [closure.id, closure])
      ).values()];
      const audience = req.path.startsWith("/api/admin/") ? "staff" : "public";

      const dayOfWeek = targetDate.getUTCDay();
      const daySchedule = await storage.getScheduleForDay(dayOfWeek);
      const schedule = daySchedule ? {
        openHour: daySchedule.openHour,
        openMinute: daySchedule.openMinute,
        lastBookingHour: daySchedule.lastBookingHour,
        lastBookingMinute: daySchedule.lastBookingMinute,
        closeHour: daySchedule.closeHour,
        closeMinute: daySchedule.closeMinute,
      } : undefined;

      const now = new Date();
      const slots = getOptimizedStartTimes(targetDate, durationMinutes,
        [...formattedBookings,
          ...closureOccupancy(closures, date, audience),
          ...closureOccupancy(closures, nextDateStr, audience)], undefined, schedule)
        .filter(slot => {
          if (audience !== "public") return true;
          // Schedule timestamps use UTC fields as Toronto wall-clock values.
          const localSlot = new Date(slot.time).toISOString();
          return !isPastTorontoSlot(localSlot.slice(0, 10), localSlot.slice(11, 16), now);
        });

      return res.json({
        ok: true,
        slots: slots.map(slot => {
          const elapsedMinutes = Math.round((new Date(slot.time).getTime() - targetDate.getTime()) / 60_000);
          const hour = Math.floor(elapsedMinutes / 60);
          const minute = elapsedMinutes % 60;
          return { ...slot, bookingTime: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
        }),
        bookings: audience === "staff" ? formattedBookings : publicOccupancy(formattedBookings),
        schedule,
        meta: {
          date,
          durationMinutes,
          totalSlots: slots.length,
          bestScore: slots.length > 0 ? slots[0].score : 0,
        }
      });
    } catch (error) {
      console.error("Error fetching optimized availability:", error);
      return res.status(500).json({ ok: false, message: "Erreur lors du calcul des disponibilités" });
    }
  };
  app.get("/api/availability/optimized", publicAvailabilityLimit, optimizedAvailability);
  app.get("/api/admin/availability/optimized", requireAdmin, optimizedAvailability);

  app.get("/api/availability", publicAvailabilityLimit, async (req: Request, res: Response) => {
    try {
      const { start, end, duration } = req.query;
      
      if (typeof start !== "string" || typeof end !== "string") {
        return res.status(400).json({ ok: false, message: "Les paramètres start et end sont requis" });
      }
      const startEpoch = Date.parse(start), endEpoch = Date.parse(end);
      if (!Number.isFinite(startEpoch) || !Number.isFinite(endEpoch) ||
          endEpoch < startEpoch || endEpoch - startEpoch > 61 * 86_400_000) {
        return res.status(400).json({ ok: false, message: "Choisissez une période valide d’au plus 62 jours." });
      }
      
      const startDate = new Date(start as string);
      startDate.setUTCHours(0, 0, 0, 0);
      
      const endDate = new Date(end as string);
      endDate.setUTCHours(23, 59, 59, 999);
      
      const durationHours = duration ? parseDurationToMinutes(String(duration)) / 60 : MIN_DURATION_HOURS;
      if (!isOfferedDurationMinutes(durationHours * 60))
        return res.status(400).json({ ok: false, message: "Durée invalide." });
      
      const bookingsStart = new Date(startDate);
      bookingsStart.setUTCDate(bookingsStart.getUTCDate() - 1);
      const bookingsEnd = new Date(endDate);
      bookingsEnd.setUTCDate(bookingsEnd.getUTCDate() + 3);
      const bookings = await storage.getBookingsByDateRange(bookingsStart, bookingsEnd);
      
      const availability: Record<string, { slots: Array<{ time: string; availableBays: string[] }>; fullyBooked: boolean }> = {};
      
      const now = new Date();
      const currentDate = new Date(startDate);
      while (currentDate <= endDate) {
        const dateStr = currentDate.toISOString().split('T')[0];
        const bayOccupancy = getBayOccupancy(bookings, currentDate);
        const nextDate = new Date(currentDate);
        nextDate.setUTCDate(nextDate.getUTCDate() + 1);
        const nextDateStr = nextDate.toISOString().split("T")[0];
        const closures = [...new Map(
          [...await getClosuresForDate(dateStr), ...await getClosuresForDate(nextDateStr)]
            .map(closure => [closure.id, closure])
        ).values()];
        const daySchedule = await storage.getScheduleForDay(currentDate.getUTCDay()) || {
          openHour: 8, openMinute: 0, lastBookingHour: 22, lastBookingMinute: 0, closeHour: 23, closeMinute: 0,
        };
        const slots = getAvailableSlots(bayOccupancy, durationHours, daySchedule)
          .map(slot => ({
            ...slot,
            availableBays: slot.availableBays.filter(bay => {
              const actual = actualCalendarSlot(dateStr, slot.time);
              return !isClosed(closures, actual.date, actual.time, durationHours * 60, bay, "public");
            }),
          }))
          .filter(slot => {
            if (!slot.availableBays.length) return false;
            const actual = actualCalendarSlot(dateStr, slot.time);
            return !isPastTorontoSlot(actual.date, actual.time, now);
          });
        
        availability[dateStr] = {
          slots,
          fullyBooked: slots.length === 0,
        };
        
        currentDate.setUTCDate(currentDate.getUTCDate() + 1);
      }
      
      return res.json({ ok: true, availability });
    } catch (error) {
      console.error("Error fetching availability:", error);
      return res.status(500).json({ ok: false, message: "Erreur lors de la récupération des disponibilités" });
    }
  });
  
  serverApp.get("/api/booking/protection", proofIssueLimit, sendBookingProof);
  app.post("/api/book", ...publicBookingProtection, async (req: Request, res: Response) => {
    try {
      const sanitizedBody = sanitizeBookingInput(req.body);
      const validatedData = bookingRequestSchema.parse(sanitizedBody);
      
      const durationMinutes = parseDurationToMinutes(validatedData.duration);
      const durationHours = durationMinutes / 60;
      
      if (!BAY_NUMBERS.includes(validatedData.bayType)) {
        return res.status(400).json({
          ok: false,
          message: `Baie invalide. Choisissez parmi: ${BAY_NUMBERS.join(', ')}.`,
        });
      }

      const bookingDateStr = validatedData.date.toISOString().split('T')[0];
      const actualRequestedSlot = actualCalendarSlot(bookingDateStr, validatedData.time);
      if (isPastTorontoSlot(actualRequestedSlot.date, actualRequestedSlot.time)) {
        return res.status(409).json({
          ok: false,
          message: "Ce créneau est déjà passé. Choisissez une heure future.",
        });
      }
      const bookingDayOfWeek = validatedData.date.getUTCDay();
      const bookingDaySchedule = await storage.getScheduleForDay(bookingDayOfWeek);
      const bookingSchedule = bookingDaySchedule ? {
        openHour: bookingDaySchedule.openHour,
        openMinute: bookingDaySchedule.openMinute,
        lastBookingHour: bookingDaySchedule.lastBookingHour,
        lastBookingMinute: bookingDaySchedule.lastBookingMinute,
        closeHour: bookingDaySchedule.closeHour,
        closeMinute: bookingDaySchedule.closeMinute,
      } : undefined;

      const bookingData: InsertBooking = {
        name: validatedData.name,
        email: validatedData.email,
        phone: validatedData.phone || null,
        date: validatedData.date,
        time: validatedData.time,
        duration: validatedData.duration,
        bayType: validatedData.bayType,
        players: validatedData.players,
        notes: validatedData.notes || null,
      };
      const nextBookingDate = new Date(`${bookingDateStr}T00:00:00.000Z`);
      nextBookingDate.setUTCDate(nextBookingDate.getUTCDate() + 1);
      const nextBookingDateStr = nextBookingDate.toISOString().slice(0, 10);
      const closures = [...new Map(
        [...await getClosuresForDate(bookingDateStr), ...await getClosuresForDate(nextBookingDateStr)]
          .map(closure => [closure.id, closure])
      ).values()];

      const { booking, conflict } = await storage.createBookingWithConflictCheck(
        bookingData,
        (existingBookings: Booking[]) => {
          // This callback runs after the date's transaction lock and its fresh
          // bookings read, immediately before the insert in the same transaction.
          const finalBayId = getConfirmationBay(
            validatedData.date,
            validatedData.time,
            durationMinutes,
            [...formatBookingsForLogic(existingBookings, bookingDateStr),
              ...closureOccupancy(closures, bookingDateStr, "public"),
              ...closureOccupancy(closures, nextBookingDateStr, "public")],
            bookingSchedule
          );
          const actualSlot = actualCalendarSlot(bookingDateStr, validatedData.time);
          if (!finalBayId || isClosed(closures, actualSlot.date, actualSlot.time, durationMinutes, finalBayId, "public")) return true;
          bookingData.bayType = finalBayId;

          for (const existing of existingBookings) {
            if (existing.bayType !== finalBayId) continue;
            const existingDate = new Date(existing.date).toISOString().slice(0, 10);
            const existingSlot = actualCalendarSlot(existingDate, existing.time);
            const existingDurationMinutes = parseDurationToMinutes(existing.duration);
            const requestedStart = new Date(`${actualSlot.date}T${actualSlot.time}:00.000Z`).getTime();
            const requestedEnd = requestedStart + durationMinutes * 60_000;
            const existingStart = new Date(`${existingSlot.date}T${existingSlot.time}:00.000Z`).getTime();
            const existingEnd = existingStart + existingDurationMinutes * 60_000;
            if (intervalsOverlap(requestedStart, requestedEnd, existingStart, existingEnd)) {
              return true;
            }
          }
          
          return false;
        }
      );

      if (conflict || !booking) {
        return res.status(409).json({
          ok: false,
          message: "Ce créneau n'est pas disponible. Veuillez choisir un autre horaire.",
        });
      }

      let calendarEventId: string | null = null;
      try {
        calendarEventId = await createCalendarEvent({
          id: booking.id,
          name: validatedData.name,
          email: validatedData.email,
          phone: validatedData.phone || null,
          date: validatedData.date,
          time: validatedData.time,
          duration: validatedData.duration,
          bayType: booking.bayType,
          players: validatedData.players,
          notes: validatedData.notes || null,
        });

        if (!calendarEventId) throw new Error("Calendar did not confirm an event ID.");
        if (calendarEventId) {
          try {
            await storage.updateBookingCalendarEventId(booking.id, calendarEventId,
              { source: "site", granted: validatedData.marketingConsent });
          } catch (dbUpdateError) {
            console.error("Failed to update calendar event ID in DB:", dbUpdateError);
            try {
              await deleteCalendarEvent(calendarEventId);
            } catch (calendarDeleteError) {
              console.error("Failed to delete orphaned calendar event:", calendarDeleteError);
            }
            await storage.deleteBooking(booking.id);
            return res.status(500).json({
              ok: false,
              message: "Erreur lors de la sauvegarde. Veuillez réessayer.",
            });
          }
        }
      } catch (calendarError) {
        console.error("Failed to create calendar event:", calendarError);
        await storage.deleteBooking(booking.id);
        return res.status(500).json({
          ok: false,
          message: "Erreur lors de la création de l'événement calendrier. Veuillez réessayer.",
        });
      }

      const withdrawalLink = await contactUnsubscribeLink(booking.email).catch(() => {
        console.warn("Booking saved; marketing withdrawal link unavailable.", { bookingId: booking.id });
        return null;
      });
      const emailStatus = await sendBookingEmails([booking], undefined, undefined, withdrawalLink);
      return res.status(201).json({
        ok: true,
        emailStatus,
        reservation: {
          id: booking.id,
          name: booking.name,
          email: booking.email,
          date: booking.date,
          time: booking.time,
          duration: booking.duration,
          bayType: booking.bayType,
          players: booking.players,
        },
        calendarEventId,
      });
    } catch (error) {
      console.error("Booking error:", error);
      
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          ok: false,
          message: "Données de réservation invalides.",
          errors: error.errors,
        });
      }

      return res.status(500).json({
        ok: false,
        message: "Une erreur est survenue. Veuillez réessayer.",
      });
    }
  });

  // No active UI uses the retired batch flow. Never enter booking or Google code.
  serverApp.post("/api/book/batch", (_req: Request, res: Response) =>
    res.status(410).json({ ok: false, message: "Ce parcours n’est plus disponible. Utilisez la page de réservation." }));

  app.get("/api/reservations", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const bookings = await storage.getAllBookings();
      return res.json({ ok: true, reservations: bookings });
    } catch (error) {
      console.error("Error fetching reservations:", error);
      return res.status(500).json({
        ok: false,
        message: "Erreur lors de la récupération des réservations.",
      });
    }
  });

  app.get("/api/availability/:date/:bayType", publicAvailabilityLimit, async (req: Request, res: Response) => {
    try {
      const date = String(req.params.date), bayType = String(req.params.bayType);
      const bookings = await storage.getBookingsByDateAndBay(new Date(date), bayType);
      
      const bookedSlots = bookings.map((b) => ({
        time: b.time,
        duration: b.duration,
      }));

      return res.json({ ok: true, bookedSlots });
    } catch (error) {
      console.error("Error checking availability:", error);
      return res.status(500).json({
        ok: false,
        message: "Erreur lors de la vérification de la disponibilité.",
      });
    }
  });

  return httpServer;
}
