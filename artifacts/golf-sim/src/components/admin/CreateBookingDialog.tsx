import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useToast } from "@/hooks/use-toast";
import { ChevronDown } from "lucide-react";
import { staffAvailableBays, staffAvailableTimes, type StaffAvailabilitySlot } from "./staffSlotTime";
import { BOOKING_DURATIONS, durationMinutes, formatDuration, formatOperatingTime } from "@workspace/booking-domain";
import { isStaffSessionExpired, readStaffBookingResponse } from "@/lib/staff-booking-response";

/** Canonical catalogue value for a stored duration, or "" when it is outside the catalogue. */
function canonicalDuration(value: string | undefined): string {
  if (!value) return "";
  const minutes = durationMinutes(value);
  return BOOKING_DURATIONS.find(d => d.minutes === minutes)?.value ?? "";
}

export interface BookingPrefill {
  date: string;
  time?: string;
  bayType?: string;
  duration?: string;
  players?: number;
  name?: string;
  email?: string;
  phone?: string;
  notes?: string;
  duplicate?: boolean;
}

async function fetchStaffSlots(date: string, durationMinutes: number): Promise<StaffAvailabilitySlot[]> {
  const response = await fetch(`${import.meta.env.BASE_URL}api/admin/availability/optimized?date=${encodeURIComponent(date)}&duration=${durationMinutes}`, {
    credentials: "same-origin",
  });
  const result = await readStaffBookingResponse<{slots: StaffAvailabilitySlot[]}>(
    response, "Impossible de charger les disponibilités. Réessayez.",
  );
  if (!Array.isArray(result.slots)) throw new Error("Réponse de disponibilités invalide. Réessayez.");
  return result.slots;
}

export default function CreateBookingDialog({ prefill, onClose }: { prefill: BookingPrefill; onClose: () => void }) {
  const [date, setDate] = useState(prefill.date);
  const [time, setTime] = useState(prefill.time || "");
  const [timePickerOpen, setTimePickerOpen] = useState(false);
  const originalOutsideCatalog = !!prefill.duration && !canonicalDuration(prefill.duration);
  const [duration, setDurationState] = useState(prefill.duration ? canonicalDuration(prefill.duration) : "1h");
  const [bayType, setBayType] = useState(prefill.bayType || "");
  const [players, setPlayers] = useState(String(prefill.players || 1));
  const [name, setName] = useState(prefill.name || "");
  const [email, setEmail] = useState(prefill.email || "");
  const [phone, setPhone] = useState(prefill.phone || "");
  const [notes, setNotes] = useState(prefill.notes || "");
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const selectedMinutes = duration ? durationMinutes(duration) : 0;
  const setDuration = (value: string) => {
    if (value === duration) return;
    setDurationState(value);
    setTime("");
    setBayType("");
  };
  const slotsQuery = useQuery({
    queryKey: ["staff-availability", date, selectedMinutes],
    queryFn: () => fetchStaffSlots(date, selectedMinutes),
    enabled: /^\d{4}-\d{2}-\d{2}$/.test(date) && selectedMinutes > 0,
    staleTime: 15000,
    refetchInterval: 15000,
    refetchOnWindowFocus: true,
  });
  const availableTimes = staffAvailableTimes(slotsQuery.data || [], bayType || undefined);
  const selectedTime = !slotsQuery.isFetching && !slotsQuery.isError && availableTimes.includes(time) ? time : "";
  const availableBays = staffAvailableBays(slotsQuery.data || [], selectedTime || undefined);
  const create = useMutation({
    mutationFn: async () => {
      const response = await fetch(`${import.meta.env.BASE_URL}api/admin/bookings`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date, time, duration, bayType, players: Number(players), name, email, phone, notes }),
      });
      return readStaffBookingResponse(response, "Impossible de créer la réservation");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["adminBookings"] });
      queryClient.invalidateQueries({ queryKey: ["availability"] });
      queryClient.invalidateQueries({ queryKey: ["optimized-slots"] });
      queryClient.invalidateQueries({ queryKey: ["staff-availability"] });
      toast({ title: "Réservation ajoutée" });
      onClose();
    },
    onError: (error: Error & { status?: number }) => {
      if (error.status === 409) {
        queryClient.invalidateQueries({ queryKey: ["staff-availability"] });
        queryClient.invalidateQueries({ queryKey: ["availability"] });
        queryClient.invalidateQueries({ queryKey: ["optimized-slots"] });
      }
      toast({ title: "Erreur", description: error.message, variant: "destructive" });
    },
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedTime || !duration || sessionExpired) return;
    create.mutate();
  };
  const sessionExpired = isStaffSessionExpired(slotsQuery.error) || isStaffSessionExpired(create.error);
  const retryAfterLogin = async () => {
    create.reset();
    const refreshed = await slotsQuery.refetch();
    if (refreshed.isSuccess) queryClient.invalidateQueries({ queryKey: ["session"] });
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !create.isPending) onClose(); }}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{prefill.duplicate ? "Dupliquer la réservation" : "Ajouter une réservation"}</DialogTitle>
          <DialogDescription>{prefill.duplicate
            ? "Nouvelle réservation : ajustez d'abord une date, une heure ou une baie disponible. L'original reste inchangé et aucun paiement n'est copié."
            : prefill.bayType && prefill.time
              ? "La date, l'heure et la baie sont préremplies depuis le calendrier. Vous pouvez les modifier."
              : "Choisissez la date et la durée, puis une heure libre et une baie disponible."}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="staff-date">Date</Label>
              <Input id="staff-date" type="date" required value={date} onChange={e => setDate(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="staff-duration">Durée</Label>
              <Select value={duration} onValueChange={setDuration}>
                <SelectTrigger id="staff-duration" aria-label="Durée" data-testid="select-staff-duration"><SelectValue placeholder="Choisir une durée" /></SelectTrigger>
                <SelectContent>{BOOKING_DURATIONS.map(d => <SelectItem key={d.value} value={d.value}>{d.label}</SelectItem>)}</SelectContent>
              </Select>
              {originalOutsideCatalog && (
                <p className="text-xs text-amber-800" role="note" data-testid="text-duplicate-duration-note">
                  Durée d'origine : {formatDuration(prefill.duration!)} (hors catalogue). Choisissez une durée offerte.
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="staff-time">Heure</Label>
              <Popover open={timePickerOpen} onOpenChange={setTimePickerOpen}>
                <PopoverTrigger asChild>
                  <Button
                    id="staff-time"
                    type="button"
                    variant="outline"
                    disabled={!duration || slotsQuery.isFetching || slotsQuery.isError || availableTimes.length === 0}
                    aria-label="Heure"
                    aria-haspopup="dialog"
                    aria-expanded={timePickerOpen}
                    className="w-full justify-between font-normal"
                  >
                    {selectedTime || "Choisir une heure"}
                    <ChevronDown className="h-4 w-4 opacity-50" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  align="start"
                  side="bottom"
                  collisionPadding={12}
                  className="w-[var(--radix-popover-trigger-width)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-2"
                >
                  <div role="group" aria-label="Heures disponibles" className="grid grid-cols-2 gap-2">
                    {availableTimes.map(value => (
                      <Button
                        key={value}
                        type="button"
                        size="sm"
                        variant={selectedTime === value ? "default" : "outline"}
                        aria-pressed={selectedTime === value}
                        className="w-full"
                        onClick={() => {
                          setTime(value);
                          setTimePickerOpen(false);
                        }}
                      >
                        {formatOperatingTime(value)}
                      </Button>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
              <p className="text-xs text-muted-foreground" role="status">
                {!duration ? "Choisissez d'abord une durée." : slotsQuery.isFetching ? "Chargement des heures disponibles..." : slotsQuery.isError ? `Erreur : ${slotsQuery.error.message}` : availableTimes.length === 0 ? "Aucune heure disponible pour cette baie." : !selectedTime && time ? "L'heure choisie n'est plus disponible." : `${availableTimes.length} heure${availableTimes.length > 1 ? "s" : ""} disponible${availableTimes.length > 1 ? "s" : ""}`}
              </p>
              {sessionExpired && (
                <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm space-y-2" data-testid="staff-session-expired">
                  <p>Ce refus concerne votre connexion, pas la date ni les heures d’ouverture. Vos champs sont conservés ici.</p>
                  <p>Reconnectez-vous dans le nouvel onglet, puis revenez à ce formulaire.</p>
                  <div className="flex flex-wrap gap-2">
                    <Button asChild size="sm" variant="outline" className="min-h-11 h-auto whitespace-normal max-w-full">
                      <a href={`${import.meta.env.BASE_URL}login`} target="_blank" rel="noopener noreferrer">Se reconnecter</a>
                    </Button>
                    <Button type="button" size="sm" variant="outline" className="min-h-11 h-auto whitespace-normal max-w-full"
                      onClick={() => void retryAfterLogin()} disabled={slotsQuery.isFetching}>
                      Recharger les heures
                    </Button>
                  </div>
                </div>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="staff-bay">Baie</Label>
              <Select value={bayType} onValueChange={setBayType} disabled={!duration || slotsQuery.isFetching || slotsQuery.isError || availableBays.length === 0}>
                <SelectTrigger id="staff-bay" aria-label="Baie"><SelectValue placeholder="Choisir une baie" /></SelectTrigger>
                <SelectContent>{availableBays.map(value => <SelectItem key={value} value={value}>Baie {value}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="staff-players">Joueurs</Label>
              <Select value={players} onValueChange={setPlayers}>
                <SelectTrigger id="staff-players" aria-label="Joueurs"><SelectValue /></SelectTrigger>
                <SelectContent>{["1", "2", "3", "4"].map(value => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="staff-name">Nom *</Label>
            <Input id="staff-name" required minLength={2} maxLength={200} value={name} onChange={e => setName(e.target.value)} />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="staff-email">Courriel (facultatif)</Label>
              <Input id="staff-email" type="email" value={email} onChange={e => setEmail(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="staff-phone">Téléphone (facultatif)</Label>
              <Input id="staff-phone" type="tel" value={phone} onChange={e => setPhone(e.target.value)} />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="staff-notes">Notes (facultatif)</Label>
            <Textarea id="staff-notes" maxLength={2000} value={notes} onChange={e => setNotes(e.target.value)} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={create.isPending}>Annuler</Button>
            <Button type="submit" disabled={create.isPending || sessionExpired || !duration || !selectedTime || !bayType}>{create.isPending ? "Enregistrement..." : "Ajouter la réservation"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}