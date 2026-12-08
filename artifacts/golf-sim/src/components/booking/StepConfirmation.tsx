import { useBookingStore } from "@/lib/booking-store";
import { Button } from "@/components/ui/button";
import { format } from "date-fns";
import { fr } from "date-fns/locale";
import { Check, Calendar, Clock, User, Trophy, ArrowRight, Loader2 } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { useEffect, useState } from "react";
import type { BookingProtection } from "@/hooks/use-booking-protection";
import { TurnstileChallenge } from "./TurnstileChallenge";
import { BOOKING_DURATIONS, bookingPrice, formatDuration, formatOperatingTime } from "@workspace/booking-domain";


async function createBooking(data: {
  bookingToken: string;
  turnstileToken: string;
  website: string;
  name: string;
  email: string;
  phone?: string;
  date: string;
  time: string;
  duration: string;
  bayType: string;
  players: number;
  notes?: string;
  marketingConsent?: boolean;
}): Promise<{ reservation: { id: string; bayType: string }; emailStatus?: "accepted" | "unavailable" }> {
  const { bookingToken, ...body } = data;
  const uncertain = "Impossible de vérifier le résultat de l’enregistrement. Contactez-nous avant de recommencer pour éviter une réservation en double.";
  let response: Response;
  try {
    response = await fetch("/api/book", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Booking-Token": bookingToken },
      body: JSON.stringify(body),
    });
  } catch { throw new Error(uncertain); }
  let result;
  try { result = await response.json(); }
  catch { throw new Error(uncertain); }
  if (!response.ok || !result.ok) {
    const knownPreWrite = ["TURNSTILE_INVALID", "TURNSTILE_UNAVAILABLE", "TURNSTILE_CONFIGURATION"].includes(result.code);
    throw Object.assign(new Error(response.status >= 500 && !knownPreWrite ? uncertain : (result.message || "Erreur lors de la réservation")), { status: response.status, code: result.code });
  }
  if (typeof result.reservation?.bayType !== "string" || typeof result.reservation?.id !== "string" || !result.reservation.id) {
    throw new Error("Le serveur n’a pas retourné une confirmation complète. Contactez-nous avant de réessayer pour éviter un doublon.");
  }
  return result;
}

export function StepConfirmation({ protection }: { protection: BookingProtection }) {
  const [website, setWebsite] = useState("");
  const [turnstileToken, setTurnstileToken] = useState("");
  useEffect(() => setTurnstileToken(""), [protection.token]);
  const { 
    selectedTimeSlot, 
    selectedDuration, 
    assignedBayId,
    proposedBayId,
    simulators,
    userDetails, 
    reset,
    isConfirmed,
    confirmationId,
    confirmBay,
    setStep,
    setIsSubmitting,
  } = useBookingStore();

  const { toast } = useToast();
  const queryClient = useQueryClient();

  const durationString = BOOKING_DURATIONS.find(d => d.minutes === selectedDuration)?.value ?? "";
  const price = selectedDuration ? bookingPrice(selectedDuration) : null;

  const bookingMutation = useMutation({
    mutationFn: createBooking,
    onSuccess: (result, request) => {
      confirmBay(request.bayType, result.reservation.bayType, result.reservation.id);
      setIsSubmitting(false);
      for (const key of ["adminBookings", "availability", "optimized-slots", "staff-availability"]) {
        queryClient.invalidateQueries({ queryKey: [key] });
      }
    },
    onError: (error: Error & { status?: number; code?: string }) => {
      setIsSubmitting(false);
      if ([400, 409].includes(error.status || 0) || ["BOOKING_PROTECTION_INVALID", "TURNSTILE_INVALID", "TURNSTILE_UNAVAILABLE"].includes(error.code || "")) void protection.refresh();
      toast({
        title: "Erreur",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const handleConfirm = () => {
    if (!selectedTimeSlot || !selectedDuration || !durationString || !userDetails || !assignedBayId || !protection.ready || !turnstileToken || bookingMutation.isPending) return;
    
    setIsSubmitting(true);
    
    const dateStr = selectedTimeSlot.split('T')[0];
    const timeStr = selectedTimeSlot.slice(11, 16);

    bookingMutation.mutate({
      bookingToken: protection.token,
      turnstileToken,
      website,
      name: userDetails.name,
      email: userDetails.email,
      phone: userDetails.phone,
      date: dateStr,
      time: timeStr,
      duration: durationString,
      bayType: assignedBayId,
      players: userDetails.players,
      notes: userDetails.notes,
      marketingConsent: userDetails.marketingConsent === true,
    });
  };

  const handleReset = () => {
    reset();
  };

  if (isConfirmed) {
    const confirmedBayName = simulators.find(s => s.id === assignedBayId)?.name || `Baie ${assignedBayId}`;
    const proposedBayName = simulators.find(s => s.id === proposedBayId)?.name || `Baie ${proposedBayId}`;
    return (
      <div className="text-center py-8 animate-in fade-in slide-in-from-bottom-4 duration-700">
        <div className="w-20 h-20 bg-primary/10 rounded-full flex items-center justify-center mx-auto mb-6">
          <Check className="w-10 h-10 text-primary" />
        </div>
        <h2 className="text-3xl font-heading font-bold text-foreground mb-4 uppercase">Réservation Confirmée !</h2>
        {confirmationId && (
          <p className="text-sm text-foreground mb-4 break-all" data-testid="booking-confirmation-reference">
            Référence de réservation : <strong className="select-all">{confirmationId}</strong>
          </p>
        )}
        <p className="text-muted-foreground max-w-sm mx-auto mb-8">
          {bookingMutation.data?.emailStatus === "accepted"
            ? <>Une confirmation vous est envoyée à <strong>{userDetails?.email}</strong>. Pensez à vérifier vos indésirables.</>
            : "Votre réservation est bien enregistrée. Notez les détails ci-dessous et préparez-vous à jouer !"}
        </p>
        {bookingMutation.data?.emailStatus === "unavailable" && (
          <p role="status" className="text-sm text-foreground bg-amber-50 border border-amber-200 rounded-lg p-4 mb-6">
            L’envoi des courriels n’a pas pu être confirmé. Votre réservation reste valide :
            ne réservez pas une deuxième fois. Au besoin, appelez le (450) 561-3815.
          </p>
        )}
        <p className="text-sm text-muted-foreground mb-8">
          Le paiement s'effectue sur place.
        </p>
        <p className="text-base font-semibold text-foreground mb-2" data-testid="confirmed-bay">
          Simulateur confirmé : {confirmedBayName}
        </p>
        {proposedBayId && proposedBayId !== assignedBayId && (
          <p className="text-sm text-primary font-medium mb-8" data-testid="bay-changed-notice">
            Votre baie a changé de {proposedBayName} à {confirmedBayName} lors de la confirmation pour assurer la meilleure disponibilité. L'heure et la durée restent les mêmes.
          </p>
        )}
        <Button onClick={handleReset} size="lg" className="min-w-[200px] rounded-full font-bold uppercase tracking-wider" data-testid="button-new-booking">
          Réserver une autre session
        </Button>
      </div>
    );
  }

  const startTimeStr = selectedTimeSlot ? formatOperatingTime(selectedTimeSlot.slice(11, 16)) : null;
  const endTimeStr = selectedTimeSlot && selectedDuration ? (() => {
    const [h, m] = selectedTimeSlot.slice(11, 16).split(':').map(Number);
    const totalMin = h * 60 + m + selectedDuration;
    return formatOperatingTime(`${String(Math.floor(totalMin / 60)).padStart(2, '0')}:${String(totalMin % 60).padStart(2, '0')}`);
  })() : null;
    
  const bayName = simulators.find(s => s.id === assignedBayId)?.name || `Baie ${assignedBayId}`;

  return (
    <div className="max-w-md mx-auto space-y-8">
      <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950" data-testid="booking-not-yet-confirmed">
        <strong>Votre réservation n’est pas encore enregistrée.</strong>{" "}
        Vérifiez les détails, puis appuyez sur « Confirmer la réservation » ci-dessous.
        Attendez ensuite l’écran « Réservation confirmée ! » et sa référence.
      </div>
      <div className="bg-[#EAE6D9]/30 rounded-xl p-6 border border-foreground/10 space-y-5">
        <div className="flex items-start gap-4">
          <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
            <Calendar className="w-5 h-5 text-primary" />
          </div>
          <div>
            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider">Date</p>
            <p className="text-base font-semibold text-foreground">
              {selectedTimeSlot && (() => {
                const [y, mo, d] = selectedTimeSlot.split('T')[0].split('-').map(Number);
                return format(new Date(y, mo - 1, d), "EEEE d MMMM yyyy", { locale: fr });
              })()}
            </p>
          </div>
        </div>

        <div className="flex items-start gap-4">
          <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
            <Clock className="w-5 h-5 text-primary" />
          </div>
          <div>
            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider">Heure</p>
            <p className="text-base font-semibold text-foreground">
              {startTimeStr} — {endTimeStr}
            </p>
            <p className="text-sm text-primary font-medium">
              Session de {selectedDuration ? formatDuration(selectedDuration) : "—"}{price !== null && ` • ${price}$`}
            </p>
          </div>
        </div>

        <div className="flex items-start gap-4">
          <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
            <User className="w-5 h-5 text-primary" />
          </div>
          <div>
            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider">Golfeur</p>
            <p className="text-base font-semibold text-foreground">{userDetails?.name}</p>
            <p className="text-sm text-muted-foreground">{userDetails?.email}</p>
            {userDetails?.phone && <p className="text-sm text-muted-foreground">{userDetails?.phone}</p>}
            <p className="text-sm text-muted-foreground">{userDetails?.players} Joueur{(userDetails?.players || 0) > 1 ? 's' : ''}</p>
          </div>
        </div>
        
        <div className="flex items-start gap-4 pt-4 border-t border-foreground/10">
           <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
            <Trophy className="w-5 h-5 text-primary" />
          </div>
           <div>
            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wider">Simulateur</p>
            <p className="text-base font-semibold text-foreground">{bayName}</p>
             <p className="text-xs text-muted-foreground mt-0.5">Baie proposée, réévaluée lors de la confirmation selon les disponibilités.</p>
          </div>
        </div>
      </div>

      <div aria-hidden="true" className="absolute -left-[10000px] top-0 h-px w-px overflow-hidden">
        <label htmlFor="booking-website">Laisser ce champ vide</label>
        <input id="booking-website" name="website" type="text" tabIndex={-1} autoComplete="off"
          value={website} onChange={event => setWebsite(event.target.value)} />
      </div>
      {!protection.ready && (
        <div role="status" className="text-sm text-muted-foreground text-center">
          {protection.error || "Préparation de la vérification de sécurité…"}
          {protection.error && <Button type="button" variant="link" onClick={() => void protection.refresh()}>Réessayer la vérification</Button>}
        </div>
      )}
      {protection.token && protection.siteKey && <TurnstileChallenge siteKey={protection.siteKey}
        binding={protection.token.split(".").at(-1) || ""} onToken={setTurnstileToken} />}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 sm:gap-4">
        <Button 
          size="lg"
          variant="outline" 
          className="w-full sm:w-auto sm:px-6 border-foreground/20 rounded-full"
          onClick={() => setStep(3)}
          disabled={bookingMutation.isPending}
          data-testid="button-back-details"
        >
          Retour
        </Button>
        <Button 
          size="lg" 
          className="w-full sm:flex-1 bg-primary hover:bg-primary/90 text-sm sm:text-base font-bold uppercase tracking-wide shadow-lg shadow-primary/20 rounded-full px-6"
          onClick={handleConfirm}
          disabled={bookingMutation.isPending || !protection.ready || !turnstileToken}
          data-testid="button-confirm"
        >
          {bookingMutation.isPending ? (
            <>
              <Loader2 className="mr-2 w-4 h-4 animate-spin shrink-0" />
              Réservation...
            </>
          ) : (
            <>
              Confirmer la réservation <ArrowRight className="ml-2 w-4 h-4 shrink-0" />
            </>
          )}
        </Button>
      </div>

      <p className="text-center text-xs text-muted-foreground">
        Le paiement s'effectue sur place. Annulation gratuite 24h à l'avance.
      </p>
    </div>
  );
}
