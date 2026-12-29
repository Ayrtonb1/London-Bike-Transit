import { useState, useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { SearchBox } from "@/components/SearchBox";
import { JourneyCard } from "@/components/JourneyCard";
import { Map } from "@/components/Map";
import { BikeRulesPanel } from "@/components/BikeRulesPanel";
import {
  planRoute,
  fetchCyclePolyline,
  cyclePolylineKey,
  type Place,
  type Journey,
  type PlanningTime,
  type RouteResponse,
} from "@/lib/transit";
import { getPeakStatus } from "@/lib/bikeRules";
import { Bike, MapPin, Clock, AlertTriangle, Navigation, ChevronLeft, ArrowDownUp, LocateFixed, Loader2, Lock, Info, X } from "lucide-react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { getCurrentLocation, hapticTap, hapticSuccess } from "@/lib/native";

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}
function nowTimeStr() {
  const d = new Date();
  d.setMinutes(d.getMinutes() + 15);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export default function Home() {
  const [fromPlace, setFromPlace] = useState<Place | null>(null);
  const [toPlace, setToPlace] = useState<Place | null>(null);
  const [selectedJourneyId, setSelectedJourneyId] = useState<string | null>(null);
  const [mobileTab, setMobileTab] = useState<"routes" | "map">("routes");

  // Planning time state
  const [timeMode, setTimeMode] = useState<"now" | "depart" | "arrive">("now");
  const [planDate, setPlanDate] = useState(todayStr);
  const [planTime, setPlanTime] = useState(nowTimeStr);

  // Lock bike mode
  const [lockBike, setLockBike] = useState(false);
  const [showLockInfo, setShowLockInfo] = useState(false);

  // Live peak status (updates every minute)
  const [livePeakStatus, setLivePeakStatus] = useState(() => getPeakStatus());
  useEffect(() => {
    const interval = setInterval(() => setLivePeakStatus(getPeakStatus()), 60000);
    return () => clearInterval(interval);
  }, []);

  // Build the PlanningTime object for the query
  const planningTime = useMemo<PlanningTime>(() => ({
    mode: timeMode,
    date: planDate.replace(/-/g, ""),       // YYYYMMDD
    time: planTime.replace(":", ""),         // HHMM
  }), [timeMode, planDate, planTime]);

  // Peak status at the planned time (or live if "now")
  const displayPeakStatus = useMemo(() => {
    if (timeMode === "now") return livePeakStatus;
    const [y, m, d] = planDate.split("-").map(Number);
    const [h, min] = planTime.split(":").map(Number);
    return getPeakStatus(new Date(y, m - 1, d, h, min));
  }, [timeMode, planDate, planTime, livePeakStatus]);

  const shouldPlanRoute = !!fromPlace && !!toPlace;

  const routeQueryKey = [
    "plan-route-v2",
    fromPlace?.lat, fromPlace?.lon,
    toPlace?.lat, toPlace?.lon,
    timeMode, planDate, planTime,
    lockBike,
  ];
  const requestKey = JSON.stringify(routeQueryKey);
  const [progress, setProgress] = useState<{ key: string; data: RouteResponse }>();
  const { data: completeRoutes, isLoading: isRouting } = useQuery({
    queryKey: routeQueryKey,
    queryFn: ({ signal }) =>
      planRoute(
        fromPlace!.lat,
        fromPlace!.lon,
        toPlace!.lat,
        toPlace!.lon,
        fromPlace!.name,
        toPlace!.name,
        planningTime,
        lockBike,
        (data) => {
          if (!signal.aborted) setProgress({ key: requestKey, data });
        },
      ),
    enabled: shouldPlanRoute,
    staleTime: timeMode === "now" ? 2 * 60 * 1000 : 10 * 60 * 1000,
  });
  const routeData = completeRoutes ?? (isRouting && progress?.key === requestKey ? progress.data : undefined);

  // Opt-in browser preview for the placement. Production bundles omit the demo.
  const previewAds = import.meta.env.DEV && new URLSearchParams(window.location.search).get("ad-preview") === "1";
  const waitingForTransit = previewAds && isRouting &&
    !routeData?.journeys.some((journey) =>
      journey.legs.some((leg) => leg.mode !== "cycle" && leg.mode !== "walking"),
    );
  const [adReadyFor, setAdReadyFor] = useState<string>();
  const [dismissedAdRequest, setDismissedAdRequest] = useState<string>();
  useEffect(() => {
    setAdReadyFor(undefined);
    if (!waitingForTransit) return;
    const timer = window.setTimeout(() => setAdReadyFor(requestKey), 2_000);
    return () => window.clearTimeout(timer);
  }, [requestKey, waitingForTransit]);
  const showAdPreview = waitingForTransit && adReadyFor === requestKey && dismissedAdRequest !== requestKey;

  useEffect(() => {
    setSelectedJourneyId(null);
    setMobileTab("routes");
  }, [requestKey]);

  useEffect(() => {
    if (completeRoutes?.journeys.length) void hapticSuccess();
  }, [completeRoutes]);

  // ── "Use my current location" ───────────────────────────────────────────
  // On iOS this triggers the native CoreLocation permission prompt; on the
  // web it falls back to the browser geolocation API. The picked coordinate
  // becomes the "from" place so the user can plan a route from where they
  // are with a single tap.
  const [isLocating, setIsLocating] = useState(false);
  async function useMyLocation() {
    void hapticTap();
    setIsLocating(true);
    try {
      const coords = await getCurrentLocation();
      if (!coords) return;
      setFromPlace({
        id: `gps:${coords.lat.toFixed(5)},${coords.lon.toFixed(5)}`,
        name: "Current location",
        address: `${coords.lat.toFixed(5)}, ${coords.lon.toFixed(5)}`,
        lat: coords.lat,
        lon: coords.lon,
        type: "gps",
      });
      setSelectedJourneyId(null);
    } finally {
      setIsLocating(false);
    }
  }

  const selectedJourney: Journey | null =
    routeData?.journeys.find((j) => j.id === selectedJourneyId) ?? routeData?.journeys[0] ?? null;

  // Baseline for the "X min vs cycling" badge — returned directly from planRoute
  // so it's always available even if the cycle-only card falls outside the top 5.
  const cycleOnlyMinutes: number | undefined = routeData?.cycleOnlyMinutes;

  // ── Real road-following cycle polylines ─────────────────────────────────
  // The journey planner returns cycle legs with no polyline (we synthesise
  // them by converting walking legs). When the user picks a journey, we
  // lazily fetch a real "Quietest"-preference cycle route from TfL for each
  // cycle leg, cached by rounded coords so re-selecting is instant. The map
  // re-renders with actual road-following paths as fetches resolve.
  const [cyclePolylines, setCyclePolylines] = useState<
    Record<string, [number, number][]>
  >({});
  // Track which fetches we've already kicked off, independent of React state,
  // so we don't refetch the same leg every time the effect re-runs.
  const inFlightRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!selectedJourney) return;
    // Fetch a real road-following polyline for every cycle leg in this
    // journey. Cached by rounded coords across selections; the ref-based
    // dedup avoids ANY race with React state updates (a previous version
    // depended on cyclePolylines and lost results to its own cleanup).
    for (const leg of selectedJourney.legs) {
      if (leg.mode !== "cycle") continue;
      if (leg.fromLat == null || leg.toLat == null) continue;
      const key = cyclePolylineKey(leg.fromLat, leg.fromLon!, leg.toLat, leg.toLon!);
      if (inFlightRef.current.has(key)) continue;
      inFlightRef.current.add(key);
      fetchCyclePolyline(leg.fromLat, leg.fromLon!, leg.toLat, leg.toLon!).then(
        (polyline) => {
          if (!polyline || polyline.length < 2) return;
          setCyclePolylines((prev) =>
            key in prev ? prev : { ...prev, [key]: polyline },
          );
        },
      );
    }
  }, [selectedJourney]);

  // Decorate the selected journey with fetched cycle polylines. The fetched
  // polyline is preferred over any existing one because the existing one may
  // be a partial walking polyline left over from leg merging.
  const enhancedSelectedJourney = useMemo<Journey | null>(() => {
    if (!selectedJourney) return null;
    return {
      ...selectedJourney,
      legs: selectedJourney.legs.map((leg) => {
        if (leg.mode !== "cycle") return leg;
        if (leg.fromLat == null || leg.toLat == null) return leg;
        const key = cyclePolylineKey(leg.fromLat, leg.fromLon!, leg.toLat, leg.toLon!);
        const fetched = cyclePolylines[key];
        if (fetched && fetched.length >= 2) return { ...leg, polyline: fetched };
        return leg;
      }),
    };
  }, [selectedJourney, cyclePolylines]);

  return (
    <div className="relative h-[100dvh] w-full overflow-hidden bg-background font-sans md:flex">
      {/* Keep the map mounted while switching between the planner and route overview. */}
      <div className="absolute inset-0 md:static md:flex-1 md:order-last">
        <Map
          fromPlace={fromPlace}
          toPlace={toPlace}
          selectedJourney={enhancedSelectedJourney}
        />

        {/* Mobile-only: "Routes" back button overlaid on the map */}
        <button
          onClick={() => setMobileTab("routes")}
          className={`md:hidden absolute left-4 top-[max(1rem,env(safe-area-inset-top))] z-10 bg-card text-card-foreground shadow-md rounded-full pl-3 pr-4 min-h-11 text-sm font-semibold items-center gap-1 border border-border active:opacity-70 ${
            mobileTab === "map" ? "flex" : "hidden"
          }`}
        >
          <ChevronLeft className="w-4 h-4" />
          Routes
        </button>
        {mobileTab === "map" && selectedJourney && (
          <div className="pointer-events-none absolute inset-x-4 bottom-[max(2.75rem,calc(env(safe-area-inset-bottom)+1rem))] z-10 rounded-2xl border border-border bg-card px-4 py-3 text-card-foreground shadow-lg md:hidden">
            <p className="font-semibold tabular-nums">{selectedJourney.totalDurationMinutes} min</p>
            <p className="text-sm text-muted-foreground">{selectedJourney.summary}</p>
          </div>
        )}
      </div>

      {/* The planner is a bottom sheet on phones and a sidebar on desktop. */}
      <div
        className={`absolute inset-x-0 bottom-0 z-20 flex h-[min(82dvh,calc(100dvh-3rem))] w-full flex-col overflow-y-auto rounded-t-[1.75rem] border-t border-border bg-card shadow-[0_-8px_32px_rgba(15,35,28,0.12)]
          md:static md:z-auto md:h-[100dvh] md:w-[400px] md:shrink-0 md:rounded-none md:border-r md:border-t-0 md:shadow-none
          ${mobileTab === "map" ? "invisible md:visible" : "visible"}`}
      >
        {/* Header */}
        <div className="shrink-0 px-5 pb-4 pt-4 md:px-6 md:pt-6">
          <div className="mb-3 flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-full bg-primary text-primary-foreground flex items-center justify-center">
              <Bike className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight">Navelo</h1>
            </div>
          </div>

          {/* Peak/Off-peak indicator — reflects planned time when set */}
          <div
            className={`flex items-center gap-2 px-3 py-2 rounded-xl mb-3 text-xs font-medium ${
              displayPeakStatus.isPeak
                ? "bg-amber-50 text-amber-800 border border-amber-200"
                : "bg-green-50 text-green-800 border border-green-200"
            }`}
            data-testid="status-peak-indicator"
          >
            {displayPeakStatus.isPeak ? (
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <Clock className="w-3.5 h-3.5 shrink-0" />
            )}
            <span>
              {displayPeakStatus.label}
              {displayPeakStatus.isPeak && (
                <span className="font-normal ml-1 opacity-80">
                  · restrictions lift at {displayPeakStatus.nextChange}
                </span>
              )}
              {timeMode !== "now" && (
                <span className="font-normal ml-1 opacity-70">· at planned time</span>
              )}
            </span>
          </div>

          {/* Search inputs */}
          <div className="relative space-y-2 pl-7">
            <div aria-hidden="true" className="pointer-events-none absolute bottom-0 left-0 top-0 flex w-5 flex-col items-center py-[1.05rem] text-primary">
              <span className="h-2.5 w-2.5 shrink-0 rounded-full border-2 border-current" />
              <span className="my-1 w-px flex-1 border-l border-dashed border-current opacity-40" />
              <MapPin className="h-4 w-4 shrink-0" />
            </div>
            <div className="flex gap-2 items-stretch">
              <div className="flex-1 min-w-0">
                <SearchBox
                  placeholder="Where from?"
                  value={fromPlace}
                  onSelect={(place) => {
                    setFromPlace(place);
                    setSelectedJourneyId(null);
                  }}
                />
              </div>
              <button
                type="button"
                onClick={useMyLocation}
                disabled={isLocating}
                aria-label="Use my current location"
                title="Use my current location"
                className="shrink-0 w-11 rounded-xl border border-border bg-background hover:bg-muted active:opacity-80 flex items-center justify-center text-primary disabled:opacity-50 transition-colors"
              >
                {isLocating ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <LocateFixed className="w-4 h-4" />
                )}
              </button>
            </div>
            <div className="flex items-stretch gap-2">
              <div className="min-w-0 flex-1">
                <SearchBox
                  placeholder="Where to?"
                  value={toPlace}
                  onSelect={(place) => {
                    setToPlace(place);
                    setSelectedJourneyId(null);
                  }}
                />
              </div>
              <button
                type="button"
                disabled={!fromPlace || !toPlace || isLocating}
                aria-label="Swap start and destination"
                title="Swap start and destination"
                className="flex w-11 shrink-0 items-center justify-center rounded-xl border border-border bg-background text-primary transition-colors hover:bg-muted active:opacity-80 disabled:opacity-50"
                onClick={() => {
                  void hapticTap();
                  setFromPlace(toPlace);
                  setToPlace(fromPlace);
                  setSelectedJourneyId(null);
                }}
              >
                <ArrowDownUp className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Departure / arrival time picker */}
          <div className="mt-3">
            <div className="flex gap-1 rounded-full bg-muted/60 p-1 text-xs">
              {(["now", "depart", "arrive"] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setTimeMode(m)}
                  className={`flex-1 rounded-full py-2 font-medium transition-all ${
                    timeMode === m
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {m === "now" ? "Leave now" : m === "depart" ? "Leave at" : "Arrive by"}
                </button>
              ))}
            </div>
            {timeMode !== "now" && (
              <div className="flex gap-2 mt-2">
                <input
                  type="date"
                  value={planDate}
                  min={todayStr()}
                  onChange={(e) => setPlanDate(e.target.value)}
                  className="flex-1 text-xs border border-border rounded-lg px-2.5 py-1.5 bg-background focus:outline-none focus:ring-1 focus:ring-primary"
                />
                <input
                  type="time"
                  value={planTime}
                  onChange={(e) => setPlanTime(e.target.value)}
                  className="w-24 text-xs border border-border rounded-lg px-2.5 py-1.5 bg-background focus:outline-none focus:ring-1 focus:ring-primary"
                />
              </div>
            )}
          </div>
        </div>

        {/* Lock bike toggle */}
        <div className="shrink-0 border-t border-border px-5 py-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Lock className={`w-3.5 h-3.5 ${lockBike ? "text-primary" : "text-muted-foreground"}`} />
              <span className={`text-sm font-medium ${lockBike ? "text-foreground" : "text-muted-foreground"}`}>
                Lock bike
              </span>
              <button
                type="button"
                onClick={() => setShowLockInfo((v) => !v)}
                className="text-muted-foreground hover:text-foreground transition-colors ml-0.5"
                aria-label="About lock bike mode"
              >
                <Info className="w-3 h-3" />
              </button>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Lock bike"
              aria-checked={lockBike}
              onClick={() => {
                void hapticTap();
                setLockBike((v) => !v);
                setSelectedJourneyId(null);
              }}
              className={`relative w-10 h-6 rounded-full transition-colors duration-200 focus:outline-none ${
                lockBike ? "bg-primary" : "bg-muted-foreground/30"
              }`}
            >
              <span
                className={`absolute top-1 w-4 h-4 rounded-full bg-white shadow-sm transition-transform duration-200 ${
                  lockBike ? "left-5" : "left-1"
                }`}
              />
            </button>
          </div>
          {showLockInfo && (
            <div className="mt-2 p-2.5 rounded-lg bg-blue-50 border border-blue-100 text-xs text-blue-800 leading-relaxed">
              Cycle to a nearby station and lock your bike there, then travel freely on <strong>any</strong> line — including buses and deep tube. Ideal for longer journeys where taking your bike isn't practical.
            </div>
          )}
        </div>

        <ScrollArea className="min-h-36 flex-1 bg-muted/25">
          <div className="space-y-4 p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
            {showAdPreview && (
              <aside aria-label="Advertisement preview" className="flex items-start justify-between gap-3 rounded-2xl border border-border bg-card px-4 py-3">
                <div>
                  <p className="text-xs font-medium text-muted-foreground">Advertisement preview</p>
                  <p className="mt-1 text-sm font-semibold">Sample sponsored card</p>
                </div>
                <button
                  type="button"
                  aria-label="Dismiss advertisement"
                  className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
                  onClick={() => setDismissedAdRequest(requestKey)}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </aside>
            )}

            {/* Bike rules reference — always visible */}
            <BikeRulesPanel />

            {/* Empty state */}
            {!shouldPlanRoute && (
              <div className="px-1 py-2 text-muted-foreground">
                <p className="text-sm">Enter a start and destination to compare cycling and public transport routes.</p>
              </div>
            )}

            {/* Loading skeleton */}
            {isRouting && !routeData && (
              <div className="space-y-3">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="animate-pulse flex flex-col gap-3 p-4 rounded-xl border border-border bg-card">
                    <div className="h-7 bg-muted rounded w-1/4"></div>
                    <div className="h-9 bg-muted rounded w-full"></div>
                    <div className="h-4 bg-muted rounded w-3/4"></div>
                  </div>
                ))}
              </div>
            )}

            {/* Route results */}
            {routeData?.journeys && (
              <div className="space-y-3">
                {routeData.journeys.length === 0 ? (
                  <div className="text-center text-muted-foreground py-6 border border-border rounded-xl bg-card px-4">
                    <AlertTriangle className="w-6 h-6 mx-auto mb-2 text-amber-500" />
                    <p className="font-medium text-foreground">
                      {routeData.filteredCount > 0
                        ? "No viable bike routes right now"
                        : "No routes found"}
                    </p>
                    <p className="text-sm mt-1">
                      {routeData.filteredCount > 0
                        ? displayPeakStatus.isPeak
                          ? `All ${routeData.filteredCount} routes have bike restrictions during peak hours. Try again after ${displayPeakStatus.nextChange}.`
                          : "The available routes use modes that don't allow bikes. Try different locations."
                        : "Try different locations in London."}
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between">
                      <h2 className="text-base font-semibold text-foreground">
                        Route options
                      </h2>
                      <span className="text-xs text-muted-foreground">
                        {isRouting ? "Finding more routes…" : `${routeData.journeys.length} option${routeData.journeys.length !== 1 ? "s" : ""}`}
                      </span>
                    </div>
                    {/* Explain why only cycling is shown when transit routes were filtered */}
                    {(() => {
                      const hasOnlyCycling = routeData.journeys.every(j => j.summary === "Cycle only");
                      const filtered = routeData.filteredCount ?? 0;
                      if (!isRouting && hasOnlyCycling && filtered > 0 && !lockBike) {
                        return (
                          <div className="p-3 rounded-xl border border-amber-200 bg-amber-50 text-xs text-amber-800 leading-relaxed">
                            <strong>{filtered} transit route{filtered !== 1 ? "s" : ""} found</strong> but {filtered === 1 ? "it uses" : "they use"} lines that don't allow bikes{displayPeakStatus.isPeak ? ` during peak hours` : ""}.
                            {" "}Try <strong>Lock bike</strong> to use any line.
                          </div>
                        );
                      }
                      return null;
                    })()}
                    {routeData.journeys.map((journey) => (
                      <JourneyCard
                        key={journey.id}
                        journey={journey}
                        isSelected={selectedJourney?.id === journey.id}
                        cycleOnlyMinutes={cycleOnlyMinutes}
                        onClick={() => {
                          void hapticTap();
                          setSelectedJourneyId(journey.id);
                        }}
                      />
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
        </ScrollArea>

        {/* Mobile-only: "View on map" sticky button — shown when a journey is selected */}
        {selectedJourney && (
          <div className="shrink-0 border-t border-border bg-card px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:hidden">
            <button
              onClick={() => {
                void hapticTap();
                setMobileTab("map");
              }}
              className="w-full flex items-center justify-center gap-2 bg-primary text-primary-foreground rounded-full py-3 text-sm font-semibold shadow-sm active:opacity-80 transition-opacity"
            >
              <Navigation className="w-4 h-4" />
              View on map
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
