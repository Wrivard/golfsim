import { useState } from "react";
import { Link } from "wouter";
import { formatDuration, formatOperatingTime } from "@workspace/booking-domain";
import {
  useGetBookingHistory,
  getGetBookingHistoryQueryKey,
  type BookingHistoryEvent,
  type BookingHistorySnapshot,
  type GetBookingHistoryParams,
  type GetBookingHistoryAction,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { History, Info, RefreshCw, ChevronLeft, ChevronRight, AlertTriangle, LogIn, Eraser } from "lucide-react";

const TZ = "America/Toronto";

const ACTION_LABEL: Record<string, { label: string; cls: string; help: string }> = {
  pending: { label: "En attente", cls: "bg-amber-50 text-amber-900 border-amber-400", help: "Tentative enregistrée, PAS encore confirmée." },
  created: { label: "Confirmée", cls: "bg-emerald-50 text-emerald-900 border-emerald-500", help: "Confirmée après association Google Agenda + base de données." },
  updated: { label: "Modifiée", cls: "bg-sky-50 text-sky-900 border-sky-400", help: "Date, heure, durée, baie ou joueurs changés." },
  deleted: { label: "Supprimée", cls: "bg-red-50 text-red-900 border-red-400", help: "Réservation retirée." },
  imported: { label: "Importée", cls: "bg-violet-50 text-violet-900 border-violet-400", help: "Importée depuis Google Agenda." },
  compensated: { label: "Annulée (correction)", cls: "bg-stone-100 text-stone-800 border-stone-400", help: "Opération incomplète annulée automatiquement." },
  failed: { label: "Échec", cls: "bg-red-100 text-red-900 border-red-600", help: "L'opération n'a pas abouti." },
};

const ORIGIN_LABEL: Record<string, string> = {
  public: "Site public",
  staff: "Personnel",
  league: "Ligue",
  calendar: "Google Agenda",
  system: "Système",
};

const dateTimeFmt = new Intl.DateTimeFormat("fr-CA", {
  timeZone: TZ, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

function formatOccurred(ts: string) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : dateTimeFmt.format(d);
}

function formatBookingDate(date: string | null) {
  if (!date) return "—";
  const [y, m, d] = date.split("T")[0].split("-").map(Number);
  if (!y || !m || !d) return date;
  return new Intl.DateTimeFormat("fr-CA", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" })
    .format(new Date(Date.UTC(y, m - 1, d, 12)));
}

function actorText(e: BookingHistoryEvent) {
  if (e.origin === "calendar") return "Auteur externe non identifiable";
  if (e.actorLabel) return e.actorLabel;
  if (e.origin === "staff" || e.origin === "league") return "Compte admin non identifié";
  return ORIGIN_LABEL[e.origin] ?? e.origin;
}

function snapshotSummary(s: BookingHistorySnapshot | null) {
  if (!s) return null;
  const parts = [formatBookingDate(s.date)];
  if (s.time) parts.push(formatOperatingTime(s.time));
  if (s.duration) parts.push(formatDuration(s.duration));
  if (s.bayType) parts.push(`Baie ${s.bayType}`);
  return parts.join(" · ");
}

const FIELDS: { key: keyof NonNullable<BookingHistorySnapshot>; label: string; fmt: (v: unknown) => string }[] = [
  { key: "date", label: "Date", fmt: (v) => formatBookingDate((v as string) ?? null) },
  { key: "time", label: "Heure", fmt: (v) => (v ? formatOperatingTime(v as string) : "—") },
  { key: "duration", label: "Durée", fmt: (v) => (v ? formatDuration(v as string) : "—") },
  { key: "bayType", label: "Baie", fmt: (v) => (v ? `Baie ${v}` : "—") },
  { key: "players", label: "Joueurs", fmt: (v) => (v == null ? "—" : String(v)) },
];

function ActionBadge({ action }: { action: string }) {
  const a = ACTION_LABEL[action] ?? { label: action, cls: "bg-stone-100 border-stone-300", help: "" };
  return (
    <span title={a.help} className={`inline-flex items-center rounded border px-2 py-0.5 text-xs font-bold uppercase tracking-wide whitespace-nowrap ${a.cls}`}>
      {a.label}
    </span>
  );
}

function Notice() {
  return (
    <div className="rounded-md border border-[#2B5734]/30 bg-[#2B5734]/5 p-3 text-sm text-[#1B1A18] flex gap-3" data-testid="text-history-notice">
      <Info className="w-4 h-4 mt-0.5 shrink-0 text-[#2B5734]" />
      <ul className="space-y-1 leading-snug">
        <li>L'historique commence à l'activation de la fonction. Aucune action antérieure n'est reconstituée.</li>
        <li><b>En attente</b> ne veut pas dire confirmée. <b>Confirmée</b> = association Google Agenda + base de données réussie. <b>Importée</b> = provient de Google Agenda.</li>
        <li>Les comptes partagés ne permettent pas d'identifier un employé précis. Pour l'origine Google Agenda, l'auteur externe n'est jamais connu.</li>
      </ul>
    </div>
  );
}

export default function BookingHistory() {
  const [action, setAction] = useState<GetBookingHistoryAction>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [bookingDate, setBookingDate] = useState("");
  const [bookingId, setBookingId] = useState("");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<BookingHistoryEvent | null>(null);

  const rangeInvalid = !!from && !!to && from > to;
  const params: GetBookingHistoryParams = { page, action };
  if (from) params.from = from;
  if (to) params.to = to;
  if (bookingDate) params.bookingDate = bookingDate;
  const trimmedId = bookingId.trim().slice(0, 100);
  if (trimmedId) params.bookingId = trimmedId;

  const query = useGetBookingHistory(params, {
    query: {
      queryKey: getGetBookingHistoryQueryKey(params),
      enabled: !rangeInvalid,
      refetchInterval: 30000,
      refetchOnWindowFocus: true,
      placeholderData: (prev) => prev,
      retry: (count, err) => (err as { status?: number })?.status !== 401 && count < 2,
    },
  });

  const status = (query.error as { status?: number } | null)?.status;
  const data = query.data;
  const hasFilters = action !== "all" || !!from || !!to || !!bookingDate || !!trimmedId;
  const resetPage = <T,>(fn: (v: T) => void) => (v: T) => { fn(v); setPage(1); };
  const clear = () => { setAction("all"); setFrom(""); setTo(""); setBookingDate(""); setBookingId(""); setPage(1); };

  let body: React.ReactNode;
  if (rangeInvalid) {
    body = <StateBox icon={<AlertTriangle className="w-6 h-6 text-amber-700" />} title="Période invalide" text="La date « Du » doit précéder la date « Au »." />;
  } else if (status === 401) {
    body = (
      <StateBox icon={<LogIn className="w-6 h-6 text-[#2B5734]" />} title="Session expirée" text="Reconnectez-vous pour consulter l'historique.">
        <Link href="/login" className="inline-flex items-center gap-2 rounded-md bg-[#2B5734] px-4 py-2 text-sm font-semibold text-white hover:bg-[#2B5734]/90" data-testid="link-history-relogin">
          <LogIn className="w-4 h-4" /> Se reconnecter
        </Link>
      </StateBox>
    );
  } else if (query.isLoading) {
    body = (
      <div className="divide-y" data-testid="status-history-loading">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="p-4 flex gap-4 items-center">
            <Skeleton className="h-5 w-24" /><Skeleton className="h-4 w-40" /><Skeleton className="h-4 flex-1" />
          </div>
        ))}
      </div>
    );
  } else if (query.isError || (data && !data.ok)) {
    body = (
      <StateBox icon={<AlertTriangle className="w-6 h-6 text-red-700" />} title="Impossible de charger l'historique" text="Vérifiez la connexion puis réessayez.">
        <Button onClick={() => query.refetch()} className="bg-[#2B5734] hover:bg-[#2B5734]/90" data-testid="button-history-retry">
          <RefreshCw className="w-4 h-4 mr-2" /> Réessayer
        </Button>
      </StateBox>
    );
  } else if (data && !data.enabled) {
    body = (
      <StateBox icon={<Info className="w-6 h-6 text-[#2B5734]" />} title="Historique non activé"
        text="La journalisation n'est pas encore activée sur ce serveur. Cela ne signifie pas qu'aucune action n'a eu lieu : elles ne sont simplement pas enregistrées." />
    );
  } else if (data && data.events.length === 0) {
    body = (
      <StateBox icon={<History className="w-6 h-6 text-muted-foreground" />} title="Aucun événement"
        text={hasFilters ? "Aucun événement ne correspond à ces filtres." : "Aucune action enregistrée depuis l'activation."}>
        {hasFilters && <Button variant="outline" onClick={clear} data-testid="button-history-clear-empty">Effacer les filtres</Button>}
      </StateBox>
    );
  } else if (data) {
    body = (
      <ul className="divide-y" data-testid="list-history">
        {data.events.map((e) => {
          const before = snapshotSummary(e.before);
          const after = snapshotSummary(e.after);
          return (
            <li key={e.id} className="p-3 md:p-4 hover:bg-[#F7F3E8]/60" data-testid={`row-history-${e.id}`}>
              <div className="flex flex-col md:flex-row md:items-center gap-2 md:gap-4">
                <div className="flex items-center gap-2 md:w-60 shrink-0">
                  <ActionBadge action={e.action} />
                  <span className="text-xs text-muted-foreground tabular-nums">{formatOccurred(e.occurredAt)}</span>
                </div>
                <div className="min-w-0 flex-1 text-sm">
                  <p className="font-semibold text-[#1B1A18] truncate">
                    {after ?? before ?? "Détails de réservation indisponibles"}
                  </p>
                  {before && after && before !== after && (
                    <p className="text-xs text-muted-foreground truncate">Avant : {before}</p>
                  )}
                  <p className="text-xs text-muted-foreground">
                    {ORIGIN_LABEL[e.origin] ?? e.origin} · {actorText(e)}
                    {e.bookingId && <> · Réf. <span className="font-mono">{e.bookingId.slice(0, 8)}</span></>}
                  </p>
                </div>
                <Button variant="outline" className="min-h-11 shrink-0 self-start md:self-center" onClick={() => setSelected(e)} data-testid={`button-history-details-${e.id}`}>
                  Détails
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    );
  }

  const showPager = !rangeInvalid && status !== 401 && data?.enabled && data.totalPages > 1;

  return (
    <Card className="shadow-lg border-none" data-testid="card-booking-history">
      <CardHeader className="bg-[#1B1A18] text-white rounded-t-lg">
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 font-heading uppercase tracking-wider">
              <History className="w-5 h-5" /> Historique des réservations
            </CardTitle>
            <CardDescription className="text-white/80">Journal en lecture seule · heures de Montréal (America/Toronto)</CardDescription>
          </div>
          <Button variant="ghost" size="sm" onClick={() => query.refetch()} disabled={query.isFetching || rangeInvalid}
            className="text-white hover:bg-white/10 hover:text-white shrink-0" data-testid="button-history-refresh" aria-label="Actualiser">
            <RefreshCw className={`w-4 h-4 ${query.isFetching ? "animate-spin" : ""}`} />
            <span className="hidden sm:inline ml-2">Actualiser</span>
          </Button>
        </div>
      </CardHeader>
      <CardContent className="p-0 bg-white">
        <div className="p-4 border-b bg-[#F7F3E8]/50 space-y-3">
          <Notice />
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="space-y-1">
              <Label className="text-xs">Action</Label>
              <Select value={action} onValueChange={resetPage((v: string) => setAction(v as GetBookingHistoryAction))}>
                <SelectTrigger className="h-10" data-testid="select-history-action"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Toutes les actions</SelectItem>
                  {Object.entries(ACTION_LABEL).map(([k, v]) => <SelectItem key={k} value={k}>{v.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="h-from" className="text-xs">Action du</Label>
              <Input id="h-from" type="date" value={from} onChange={(e) => { setFrom(e.target.value); setPage(1); }} className="h-10" data-testid="input-history-from" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="h-to" className="text-xs">Action au</Label>
              <Input id="h-to" type="date" value={to} onChange={(e) => { setTo(e.target.value); setPage(1); }} className="h-10" data-testid="input-history-to" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="h-bdate" className="text-xs">Date de la réservation</Label>
              <Input id="h-bdate" type="date" value={bookingDate} onChange={(e) => { setBookingDate(e.target.value); setPage(1); }} className="h-10" data-testid="input-history-booking-date" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="h-ref" className="text-xs">Référence (partielle)</Label>
              <Input id="h-ref" value={bookingId} maxLength={100} placeholder="ex. 3f9a2c" onChange={(e) => { setBookingId(e.target.value); setPage(1); }} className="h-10 font-mono" data-testid="input-history-booking-id" />
            </div>
          </div>
          <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
            <span data-testid="text-history-total">
              {data?.enabled && !rangeInvalid && status !== 401 ? `${data.total} événement(s)` : ""}
            </span>
            {hasFilters && (
              <Button variant="ghost" size="sm" onClick={clear} data-testid="button-history-clear">
                <Eraser className="w-4 h-4 mr-1" /> Effacer les filtres
              </Button>
            )}
          </div>
        </div>

        {body}

        {showPager && data && (
          <div className="flex items-center justify-between gap-2 p-3 border-t bg-[#F7F3E8]/40">
            <Button variant="outline" className="min-h-11" disabled={page <= 1 || query.isFetching} onClick={() => setPage((p) => Math.max(1, p - 1))} data-testid="button-history-prev">
              <ChevronLeft className="w-4 h-4 mr-1" /> Précédent
            </Button>
            <span className="text-sm tabular-nums" data-testid="text-history-page">Page {data.page} sur {data.totalPages}</span>
            <Button variant="outline" className="min-h-11" disabled={page >= data.totalPages || query.isFetching} onClick={() => setPage((p) => p + 1)} data-testid="button-history-next">
              Suivant <ChevronRight className="w-4 h-4 ml-1" />
            </Button>
          </div>
        )}
      </CardContent>

      <Dialog open={!!selected} onOpenChange={(o) => !o && setSelected(null)}>
        <DialogContent className="max-w-lg max-h-[90dvh] overflow-y-auto bg-[#F7F3E8]">
          {selected && (
            <>
              <DialogHeader>
                <DialogTitle className="font-heading uppercase tracking-wider flex items-center gap-2">
                  Détail de l'événement <ActionBadge action={selected.action} />
                </DialogTitle>
                <DialogDescription>{ACTION_LABEL[selected.action]?.help}</DialogDescription>
              </DialogHeader>
              <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5 text-sm" data-testid="dialog-history-details">
                <dt className="text-muted-foreground">Moment</dt><dd className="tabular-nums">{formatOccurred(selected.occurredAt)} (heure de Montréal)</dd>
                <dt className="text-muted-foreground">Origine</dt><dd>{ORIGIN_LABEL[selected.origin] ?? selected.origin}</dd>
                <dt className="text-muted-foreground">Auteur</dt><dd>{actorText(selected)}</dd>
                {selected.reason && (<><dt className="text-muted-foreground">Motif</dt><dd>{selected.reason}</dd></>)}
              </dl>
              <div className="rounded-md border bg-white overflow-hidden">
                <table className="w-full text-sm">
                  <thead className="bg-[#1B1A18] text-white">
                    <tr><th className="text-left p-2 font-semibold">Champ</th><th className="text-left p-2 font-semibold">Avant</th><th className="text-left p-2 font-semibold">{selected.action === "failed" ? "Tentative (non validée)" : "Après"}</th></tr>
                  </thead>
                  <tbody className="divide-y">
                    {FIELDS.map((f) => {
                      const b = selected.before ? f.fmt(selected.before[f.key]) : "—";
                      const a = selected.after ? f.fmt(selected.after[f.key]) : "—";
                      const changed = !!selected.before && !!selected.after && b !== a;
                      return (
                        <tr key={f.key} className={changed ? "bg-amber-50" : ""}>
                          <td className="p-2 text-muted-foreground">{f.label}</td>
                          <td className="p-2">{b}</td>
                          <td className={`p-2 ${changed ? "font-bold" : ""}`}>{a}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="space-y-2 text-xs">
                <p className="font-semibold uppercase tracking-wide text-muted-foreground">Références de dépannage</p>
                {[["Réservation", selected.bookingId ?? "Aucune"], ["Événement Google", selected.googleEventId ?? "Non associé"],
                  ["Corrélation", selected.correlationId], ["Source (empreinte)", selected.sourceRef], ["Trace", selected.id]].map(([k, v]) => (
                  <div key={k}>
                    <span className="text-muted-foreground">{k}</span>
                    <p className="font-mono break-all bg-white border rounded px-2 py-1 select-all">{v}</p>
                  </div>
                ))}
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}

function StateBox({ icon, title, text, children }: { icon: React.ReactNode; title: string; text: string; children?: React.ReactNode }) {
  return (
    <div className="p-8 flex flex-col items-center text-center gap-3" data-testid="status-history-state">
      <div className="w-12 h-12 rounded-full bg-[#F7F3E8] flex items-center justify-center">{icon}</div>
      <p className="font-heading uppercase tracking-wider text-[#1B1A18]">{title}</p>
      <p className="text-sm text-muted-foreground max-w-md">{text}</p>
      {children}
    </div>
  );
}
