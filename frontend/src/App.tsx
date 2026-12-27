"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, initializeCsrf, jsonBody } from "./api";

type User = { id: number; email: string; role: "customer" | "organizer" };
type Session = { authenticated: boolean; user?: User };
type EventInfo = {
  id: number;
  name: string;
  starts_at: string;
  seat_count: number;
};
type SeatInfo = {
  label: string;
  row: string;
  number: number;
  section: string;
  price_poisha: number;
  state: "available" | "held" | "sold";
};
type SeatSnapshot = {
  type: "snapshot";
  server_time: string;
  revision: number;
  max_booking_seats: number;
  hold_minutes: number;
  seats: SeatInfo[];
};
type BookingSeat = {
  label: string;
  section: string;
  net_price: string;
  cancelled: boolean;
  refund: string;
  ticket_code: string | null;
};
type Booking = {
  id: number;
  event_id: number;
  event_name: string;
  state: string;
  status_reason: string;
  created_at: string;
  expires_at: string;
  payment_ref: string;
  breakdown: {
    gross: string;
    early_bird: string;
    discount: string;
    service_fee: string;
    vat: string;
    payable_bdt: number;
  };
  refunded: string;
  seats: BookingSeat[];
};
type Report = {
  daily: { date: string; bookings: number; revenue_bdt: number }[];
  sections: {
    code: string;
    name: string;
    capacity: number;
    sold: number;
    occupancy_percent: number;
  }[];
  refunds_paid_poisha: number;
  bookings: {
    id: number;
    email: string;
    state: string;
    reason: string;
    created_at: string;
    payable_bdt: number;
  }[];
  next_cursor: string | null;
};
type View = "map" | "checkout" | "bookings" | "reports";

const formatBdt = (value: string | number) =>
  `৳${typeof value === "number" ? value.toLocaleString("en-BD") : Number(value).toLocaleString("en-BD", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function readMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [events, setEvents] = useState<EventInfo[]>([]);
  const [eventId, setEventId] = useState<number | null>(null);
  const [snapshot, setSnapshot] = useState<SeatSnapshot | null>(null);
  const [view, setView] = useState<View>("map");
  const [sectionFilter, setSectionFilter] = useState("All");
  const [selection, setSelection] = useState<string[]>([]);
  const [booking, setBooking] = useState<Booking | null>(null);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [coupon, setCoupon] = useState("");
  const [holdKey, setHoldKey] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [socketState, setSocketState] = useState<
    "connecting" | "live" | "reconnecting"
  >("connecting");
  const [remaining, setRemaining] = useState(0);
  const [email, setEmail] = useState("customer@example.test");
  const [password, setPassword] = useState("");
  const [report, setReport] = useState<Report | null>(null);
  const [reportFrom, setReportFrom] = useState("2026-12-01");
  const [reportTo, setReportTo] = useState("2027-01-31");
  const [reportSearch, setReportSearch] = useState("");
  const [reportState, setReportState] = useState("");
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<number | null>(null);
  const serverOffset = useRef(0);
  const revision = useRef(0);
  const selectionRef = useRef(selection);
  const snapshotRef = useRef(snapshot);
  const holdPendingLabels = useRef<string[]>([]);
  selectionRef.current = selection;
  snapshotRef.current = snapshot;

  const refreshSession = useCallback(async () => {
    await initializeCsrf();
    const current = await api<Session>("/api/session/");
    setSession(current);
    if (current.authenticated) {
      const eventList = await api<EventInfo[]>("/api/events/");
      setEvents(eventList);
      setEventId((previous) => previous ?? eventList[0]?.id ?? null);
    }
  }, []);

  useEffect(() => {
    refreshSession().catch((reason: unknown) => setError(readMessage(reason)));
  }, [refreshSession]);

  useEffect(() => {
    if (!session?.authenticated) return;
    const savedId = sessionStorage.getItem("activeBookingId");
    if (!savedId) return;
    api<Booking>(`/api/bookings/${savedId}/`)
      .then((saved) => {
        setBooking(saved);
        setView("checkout");
      })
      .catch(() => sessionStorage.removeItem("activeBookingId"));
  }, [session?.authenticated]);

  useEffect(() => {
    if (
      !eventId ||
      !session?.authenticated ||
      session.user?.role !== "customer"
    )
      return;
    let disposed = false;
    let attempts = 0;
    const connect = () => {
      if (disposed) return;
      setSocketState(attempts === 0 ? "connecting" : "reconnecting");
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(
        `${protocol}//${window.location.host}/ws/events/${eventId}/seats/`,
      );
      socketRef.current = socket;
      socket.onopen = () => {
        attempts = 0;
        setSocketState("live");
        setError("");
      };
      socket.onmessage = (message) => {
        const data = JSON.parse(message.data) as SeatSnapshot & {
          type: string;
          changes?: { seat: string; state: SeatInfo["state"] }[];
        };
        if (data.type === "snapshot") {
          const full = data as SeatSnapshot;
          if (full.revision < revision.current) return;
          revision.current = full.revision;
          serverOffset.current =
            Date.now() - new Date(full.server_time).getTime();
          setSnapshot(full);
          return;
        }
        if (
          data.type === "seat_update" &&
          data.revision !== revision.current + 1
        ) {
          socket.send(JSON.stringify({ type: "resync" }));
          return;
        }
        if (
          data.type === "seat_update" &&
          snapshotRef.current &&
          data.changes
        ) {
          revision.current = data.revision;
          const changes = new Map(
            data.changes.map((change) => [change.seat, change.state]),
          );
          setSnapshot(
            (current) =>
              current && {
                ...current,
                revision: data.revision,
                seats: current.seats.map((seat) => ({
                  ...seat,
                  state: changes.get(seat.label) ?? seat.state,
                })),
              },
          );
          const unavailable = data.changes
            .filter((change) => change.state !== "available")
            .map((change) => change.seat);
          const lost = unavailable.filter(
            (label) =>
              selectionRef.current.includes(label) &&
              !holdPendingLabels.current.includes(label),
          );
          if (lost.length) {
            setSelection((current) =>
              current.filter((label) => !unavailable.includes(label)),
            );
            setNotice(
              `A selected seat was taken: ${lost.join(", ")}. Other seats remain selected.`,
            );
          }
        }
      };
      socket.onerror = () => socket.close();
      socket.onclose = () => {
        if (disposed) return;
        setSocketState("reconnecting");
        attempts += 1;
        reconnectTimer.current = window.setTimeout(
          connect,
          Math.min(15_000, 500 * 2 ** Math.min(attempts, 5)),
        );
      };
    };
    connect();
    return () => {
      disposed = true;
      if (reconnectTimer.current !== null)
        window.clearTimeout(reconnectTimer.current);
      socketRef.current?.close();
    };
  }, [eventId, session?.authenticated, session?.user?.role]);

  useEffect(() => {
    if (
      !eventId ||
      !session?.authenticated ||
      session.user?.role !== "customer"
    )
      return;
    let active = true;
    setSnapshot(null);
    revision.current = 0;
    api<SeatSnapshot>(`/api/events/${eventId}/seats/`)
      .then((full) => {
        if (!active || full.revision < revision.current) return;
        revision.current = full.revision;
        serverOffset.current =
          Date.now() - new Date(full.server_time).getTime();
        setSnapshot((current) =>
          current && current.revision > full.revision ? current : full,
        );
        setError("");
      })
      .catch((reason: unknown) => {
        if (active && !snapshotRef.current) {
          setError(`Unable to load the seat map: ${readMessage(reason)}`);
        }
      });
    return () => {
      active = false;
    };
  }, [eventId, session?.authenticated, session?.user?.role]);

  useEffect(() => {
    if (!booking || booking.state !== "awaiting_payment") return;
    const update = () => {
      const end = new Date(booking.expires_at).getTime();
      const seconds = Math.max(
        0,
        Math.ceil((end - (Date.now() - serverOffset.current)) / 1000),
      );
      setRemaining(seconds);
      if (seconds === 0) {
        setBooking((current) =>
          current ? { ...current, state: "expired" } : current,
        );
        setNotice(
          "Your hold expired. Return to the seat map to choose available seats again.",
        );
      }
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [booking?.expires_at, booking?.state]);

  const sections = useMemo(
    () =>
      Array.from(new Set(snapshot?.seats.map((seat) => seat.section) ?? [])),
    [snapshot],
  );
  const maxBookingSeats = snapshot?.max_booking_seats ?? 0;
  const visibleSeats = useMemo(
    () =>
      (snapshot?.seats ?? []).filter(
        (seat) => sectionFilter === "All" || seat.section === sectionFilter,
      ),
    [snapshot, sectionFilter],
  );
  const rows = useMemo(() => {
    const group = new Map<string, SeatInfo[]>();
    for (const seat of visibleSeats)
      group.set(seat.row, [...(group.get(seat.row) ?? []), seat]);
    return Array.from(group.entries()).sort(
      (a, b) => a[1][0].number - b[1][0].number || a[0].localeCompare(b[0]),
    );
  }, [visibleSeats]);

  async function loginUser(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      await api("/api/session/", {
        method: "POST",
        body: jsonBody({ email, password }),
      });
      await refreshSession();
    } catch (reason) {
      setError(readMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function logoutUser() {
    try {
      await api("/api/session/", { method: "DELETE" });
      setSession({ authenticated: false });
      setSnapshot(null);
      setSelection([]);
      setBooking(null);
    } catch (reason) {
      setError(readMessage(reason));
    }
  }

  async function loadSnapshot() {
    if (!eventId) return;
    try {
      const full = await api<SeatSnapshot>(`/api/events/${eventId}/seats/`);
      setSnapshot(full);
      revision.current = full.revision;
      serverOffset.current = Date.now() - new Date(full.server_time).getTime();
      setError("");
    } catch (reason) {
      setError(readMessage(reason));
    }
  }

  function toggleSeat(seat: SeatInfo) {
    if (seat.state !== "available") return;
    setError("");
    setNotice("");
    setSelection((current) =>
      current.includes(seat.label)
        ? current.filter((label) => label !== seat.label)
        : current.length < maxBookingSeats
          ? [...current, seat.label]
          : current,
    );
    if (
      !selection.includes(seat.label) &&
      selection.length >= maxBookingSeats
    ) {
      setNotice(`A booking can contain at most ${maxBookingSeats} seats.`);
    }
  }

  async function holdSeats() {
    if (!eventId || selection.length === 0) return;
    setBusy(true);
    setError("");
    setNotice("");
    const key = holdKey || crypto.randomUUID();
    setHoldKey(key);
    holdPendingLabels.current = [...selection];
    try {
      const result = await api<{ hold: Booking }>(
        `/api/events/${eventId}/holds/`,
        {
          method: "POST",
          headers: { "Idempotency-Key": key },
          body: jsonBody({ seats: selection, coupon: coupon.trim() || null }),
        },
      );
      setBooking(result.hold);
      sessionStorage.setItem("activeBookingId", String(result.hold.id));
      setSelection([]);
      setView("checkout");
      setNotice(
        `Seats held for ${snapshot?.hold_minutes ?? "the configured time"} minutes. Complete payment before the countdown ends.`,
      );
    } catch (reason) {
      const details = reason as Error & {
        body?: { taken?: string[]; violations?: { message: string }[] };
      };
      if (details.body?.taken?.length) {
        const taken = details.body.taken;
        setSelection((current) =>
          current.filter((label) => !taken.includes(label)),
        );
        setNotice(
          `No longer available: ${taken.join(", ")}. Your other selected seats remain selected.`,
        );
        await loadSnapshot();
      }
      setError(
        details.body?.violations?.length
          ? details.body.violations
              .map((violation) => violation.message)
              .join(" ")
          : readMessage(reason),
      );
    } finally {
      holdPendingLabels.current = [];
      setBusy(false);
    }
  }

  async function simulatePayment(
    action: "succeed" | "fail" | "duplicate" | "late",
  ) {
    if (!booking) return;
    setBusy(true);
    try {
      const result = await api<{
        state?: string;
        queued?: boolean;
        reason?: string;
      }>(`/api/bookings/${booking.id}/simulate-payment/`, {
        method: "POST",
        body: jsonBody({ action }),
      });
      if (result.queued) {
        setNotice(
          "The gateway will send this success after its 9-minute delay. Keep this page open or check My bookings later.",
        );
      } else {
        const updated = await api<Booking>(`/api/bookings/${booking.id}/`);
        setBooking(updated);
        if (
          updated.state === "paid" ||
          updated.state === "refund_pending" ||
          updated.state === "refunded"
        ) {
          sessionStorage.removeItem("activeBookingId");
        }
        setNotice(
          result.reason === "seats_unavailable"
            ? "Payment arrived after the seats were sold. Your booking is marked for a full refund."
            : `Gateway response received: ${result.state}.`,
        );
      }
    } catch (reason) {
      setError(readMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function loadBookings() {
    setBusy(true);
    setError("");
    try {
      setBookings(await api<Booking[]>("/api/bookings/"));
      setView("bookings");
    } catch (reason) {
      setError(readMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function cancelSeat(bookingId: number, seatLabel: string) {
    setBusy(true);
    try {
      const result = await api<{ booking: Booking; refund_bdt: string }>(
        `/api/bookings/${bookingId}/cancel/`,
        {
          method: "POST",
          body: jsonBody({ seats: [seatLabel] }),
        },
      );
      setBookings((current) =>
        current.map((item) => (item.id === bookingId ? result.booking : item)),
      );
      setNotice(
        `${seatLabel} cancelled. Refund: ${formatBdt(result.refund_bdt)}.`,
      );
    } catch (reason) {
      setError(readMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function loadReport(cursor?: string) {
    if (!eventId) return;
    setBusy(true);
    setError("");
    const query = new URLSearchParams({
      from: reportFrom,
      to: reportTo,
      email: reportSearch,
      state: reportState,
      limit: "50",
    });
    if (cursor) query.set("cursor", cursor);
    try {
      const next = await api<Report>(
        `/api/events/${eventId}/reports/?${query}`,
      );
      setReport((current) =>
        cursor && current
          ? { ...next, bookings: [...current.bookings, ...next.bookings] }
          : next,
      );
      setView("reports");
    } catch (reason) {
      setError(readMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  if (!session) {
    return (
      <main className="loading" aria-live="polite">
        {error ? (
          <section className="session-error" role="alert">
            <h1>Unable to start your secure session</h1>
            <p>{error}</p>
            <button
              className="primary"
              onClick={() => {
                setError("");
                refreshSession().catch((reason: unknown) =>
                  setError(readMessage(reason)),
                );
              }}
            >
              Try again
            </button>
          </section>
        ) : (
          "Preparing a secure ticketing session…"
        )}
      </main>
    );
  }
  if (!session.authenticated) {
    return (
      <main className="login-shell">
        <section className="login-card" aria-labelledby="login-title">
          <span className="eyebrow">WINTERSTAGE · DHAKA</span>
          <h1 id="login-title">Your night starts here.</h1>
          <p>Sign in to choose seats for Dhaka Winter Concert.</p>
          {error && (
            <p className="alert error" role="alert">
              {error}
            </p>
          )}
          <form onSubmit={loginUser}>
            <label>
              Email
              <input
                type="email"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </label>
            <label>
              Password
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </label>
            <button className="primary full" disabled={busy}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
          </form>
          <div className="demo-accounts" aria-label="Demo accounts">
            <p>Demo accounts</p>
            <button
              type="button"
              className="demo-account"
              onClick={() => {
                setEmail("customer@example.test");
                setPassword("customer-demo-pass");
              }}
            >
              <span>Customer</span>
              <strong>customer@example.test</strong>
              <small>customer-demo-pass</small>
            </button>
            <button
              type="button"
              className="demo-account"
              onClick={() => {
                setEmail("organizer@example.test");
                setPassword("organizer-demo-pass");
              }}
            >
              <span>Organizer</span>
              <strong>organizer@example.test</strong>
              <small>organizer-demo-pass</small>
            </button>
          </div>
        </section>
      </main>
    );
  }

  const currentEvent = events.find((item) => item.id === eventId);
  const timeText = `${Math.floor(remaining / 60)
    .toString()
    .padStart(2, "0")}:${(remaining % 60).toString().padStart(2, "0")}`;
  const isOrganizer = session.user?.role === "organizer";
  const reportRevenue =
    report?.daily.reduce((total, day) => total + day.revenue_bdt, 0) ?? 0;
  const reportBookings =
    report?.daily.reduce((total, day) => total + day.bookings, 0) ?? 0;
  const reportSold =
    report?.sections.reduce((total, section) => total + section.sold, 0) ?? 0;
  const reportCapacity =
    report?.sections.reduce((total, section) => total + section.capacity, 0) ??
    0;
  const reportOccupancy = reportCapacity
    ? Math.round((reportSold * 10000) / reportCapacity) / 100
    : 0;
  const chartPoints = (report?.daily ?? []).slice(-12);
  const chartMax = Math.max(1, ...chartPoints.map((day) => day.revenue_bdt));
  const chartLine = chartPoints
    .map((day, index) => {
      const x =
        chartPoints.length < 2 ? 50 : (index / (chartPoints.length - 1)) * 100;
      const y = 90 - (day.revenue_bdt / chartMax) * 78;
      return `${x},${y}`;
    })
    .join(" ");
  const sectionColors = ["#8b4dff", "#ffae25", "#3486ff", "#14b889", "#ee5e9d"];

  return (
    <div className="app-shell">
      <header className="topbar">
        <a
          className="brand"
          href="#"
          onClick={(event) => {
            event.preventDefault();
            setView(isOrganizer ? "reports" : "map");
          }}
        >
          <span className="brand-mark" aria-hidden="true">
            ✦
          </span>{" "}
          Event<span className="brand-light">Ticket</span>
        </a>
        <nav className="top-navigation" aria-label="Primary">
          {!isOrganizer && (
            <button
              className={view === "map" ? "current" : ""}
              onClick={() => setView("map")}
            >
              Events
            </button>
          )}
          {!isOrganizer && (
            <button
              className={view === "bookings" ? "current" : ""}
              onClick={loadBookings}
            >
              My Bookings
            </button>
          )}
          {isOrganizer && (
            <button
              className={view === "reports" ? "current" : ""}
              onClick={() => loadReport()}
            >
              Dashboard
            </button>
          )}
        </nav>
        <div className="account">
          <span className="account-avatar" aria-hidden="true">
            {(session.user?.email?.[0] ?? "U").toUpperCase()}
          </span>
          <span className="account-name">{session.user?.email}</span>
          <button className="text-button" onClick={logoutUser}>
            Sign out
          </button>
        </div>
      </header>
      <main
        className={`content content-${view}${isOrganizer ? " organizer-content" : ""}`}
      >
        <div className="page-heading">
          <div>
            <span className="eyebrow">
              {isOrganizer ? "ORGANIZER STUDIO" : "LIVE TICKETING"}
            </span>
            <h1>
              {isOrganizer
                ? "Event overview"
                : (currentEvent?.name ?? "Choose your seats")}
            </h1>
            {currentEvent && (
              <p>
                {new Date(currentEvent.starts_at).toLocaleString("en-BD", {
                  dateStyle: "full",
                  timeStyle: "short",
                  timeZone: "Asia/Dhaka",
                })}{" "}
                · Dhaka
              </p>
            )}
          </div>
          {events.length > 1 && (
            <label className="event-picker">
              Event
              <select
                value={eventId ?? ""}
                onChange={(event) => {
                  setEventId(Number(event.target.value));
                  setReport(null);
                }}
              >
                {events.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <nav className="tabs" aria-label="Main navigation">
          {!isOrganizer && (
            <button
              className={view === "map" ? "active" : ""}
              onClick={() => setView("map")}
            >
              Seat map
            </button>
          )}
          {booking && !isOrganizer && (
            <button
              className={view === "checkout" ? "active" : ""}
              onClick={() => setView("checkout")}
            >
              Checkout
            </button>
          )}
          {!isOrganizer && (
            <button
              className={view === "bookings" ? "active" : ""}
              onClick={loadBookings}
            >
              My bookings
            </button>
          )}
          {isOrganizer && (
            <button
              className={view === "reports" ? "active" : ""}
              onClick={() => loadReport()}
            >
              Dashboard
            </button>
          )}
        </nav>
        {error && (
          <div className="alert error" role="alert">
            {error}
            <button aria-label="Dismiss error" onClick={() => setError("")}>
              ×
            </button>
          </div>
        )}
        {notice && (
          <div className="alert info" role="status">
            {notice}
            <button aria-label="Dismiss message" onClick={() => setNotice("")}>
              ×
            </button>
          </div>
        )}

        {!isOrganizer && view === "map" && (
          <section className="map-layout" aria-label="Choose concert seats">
            <aside className="event-card panel">
              <div className="event-art" aria-hidden="true">
                <span>
                  LIVE
                  <br />
                  MUSIC
                </span>
              </div>
              <div className="event-card-body">
                <span className="event-badge">● Live event</span>
                <h2>{currentEvent?.name ?? "Concert event"}</h2>
                {currentEvent && (
                  <p className="event-date">
                    {new Date(currentEvent.starts_at).toLocaleString("en-BD", {
                      weekday: "short",
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                      timeZone: "Asia/Dhaka",
                    })}
                  </p>
                )}
                <p className="venue-line">◉ Dhaka, Bangladesh</p>
                <div className="event-divider" />
                <span className="eyebrow">PRICE CATEGORIES</span>
                <div className="category-list">
                  {Array.from(
                    new Map(
                      (snapshot?.seats ?? []).map((seat) => [
                        seat.section,
                        seat.price_poisha,
                      ]),
                    ).entries(),
                  ).map(([section, price], index) => (
                    <div className="category-row" key={section}>
                      <span>
                        <i
                          style={{
                            backgroundColor:
                              sectionColors[index % sectionColors.length],
                          }}
                        />
                        {section}
                      </span>
                      <b>{formatBdt(price / 100)}</b>
                    </div>
                  ))}
                  {!snapshot && (
                    <p className="subtle tiny">Loading venue prices…</p>
                  )}
                </div>
              </div>
            </aside>
            <div className="map-main panel">
              <div className="map-tools">
                <div>
                  <h2>
                    <span className="section-icon" aria-hidden="true">
                      ▦
                    </span>{" "}
                    Select your seats
                  </h2>
                  <p>
                    Tap a seat to add or remove it · Maximum{" "}
                    {maxBookingSeats || "…"} seats
                  </p>
                </div>
                <span className={`live-status ${socketState}`}>
                  <i />
                  {socketState === "live"
                    ? "Live · 1s ago"
                    : socketState === "connecting"
                      ? "Connecting…"
                      : "Reconnecting"}
                </span>
              </div>
              <button
                className="refresh-map"
                onClick={loadSnapshot}
                aria-label="Refresh seat map"
              >
                ↻
              </button>
              <div
                className="section-filters"
                role="group"
                aria-label="Filter seat sections"
              >
                {["All", ...sections].map((section) => (
                  <button
                    key={section}
                    className={sectionFilter === section ? "chosen" : ""}
                    onClick={() => setSectionFilter(section)}
                  >
                    {section}
                  </button>
                ))}
              </div>
              <div className="stage" aria-label="Stage">
                STAGE
              </div>
              {!snapshot ? (
                <div className="empty-state">
                  <span className="spinner" />
                  Loading live seat map…
                </div>
              ) : rows.length === 0 ? (
                <div className="empty-state">No seats in this section.</div>
              ) : (
                <div className="seat-grid">
                  {rows.map(([row, seats]) => (
                    <div className="seat-row" key={row}>
                      <span className="row-label">ROW {row}</span>
                      <div className="seat-cells">
                        {seats.map((seat) => {
                          const selected = selection.includes(seat.label);
                          return (
                            <button
                              key={seat.label}
                              className={`seat ${seat.state} ${selected ? "selected" : ""} section-${seat.section.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}`}
                              aria-label={`Seat ${seat.label}, ${selected ? "selected" : seat.state}, ${formatBdt(seat.price_poisha / 100)}`}
                              aria-pressed={selected}
                              disabled={seat.state !== "available"}
                              onClick={() => toggleSeat(seat)}
                              title={`${seat.label} · ${seat.state} · ${formatBdt(seat.price_poisha / 100)}`}
                            >
                              <span>{seat.number}</span>
                              <small aria-hidden="true">
                                {seat.state === "held"
                                  ? "H"
                                  : seat.state === "sold"
                                    ? "×"
                                    : selected
                                      ? "✓"
                                      : ""}
                              </small>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="legend" aria-label="Seat status legend">
                <span>
                  <i className="available-dot" />
                  Available
                </span>
                <span>
                  <i className="selected-dot">✓</i>Selected
                </span>
                <span>
                  <i className="held-dot">H</i>Held
                </span>
                <span>
                  <i className="sold-dot">×</i>Sold
                </span>
              </div>
            </div>
            <aside className="selection-panel panel">
              <span className="eyebrow">YOUR SELECTION</span>
              <h2>
                {selection.length} {selection.length === 1 ? "seat" : "seats"}
              </h2>
              <div className="selected-list">
                {selection.length ? (
                  selection.map((label) => {
                    const seat = snapshot?.seats.find(
                      (item) => item.label === label,
                    );
                    return (
                      <div className="selected-item" key={label}>
                        <span>
                          {label}
                          <small>{seat?.section}</small>
                        </span>
                        <b>{formatBdt((seat?.price_poisha ?? 0) / 100)}</b>
                      </div>
                    );
                  })
                ) : (
                  <p className="subtle">
                    Choose seats on the map to see them here.
                  </p>
                )}
              </div>
              <label className="coupon-label">
                Coupon (optional)
                <input
                  value={coupon}
                  onChange={(event) => setCoupon(event.target.value)}
                  placeholder="Enter coupon code"
                />
              </label>
              <button
                className="primary full"
                disabled={!selection.length || busy}
                onClick={holdSeats}
              >
                {busy ? "Checking seats…" : "Hold seats & continue"}
              </button>
              <p className="subtle tiny">
                A hold lasts {snapshot?.hold_minutes ?? "…"} minutes. Final
                pricing is fixed when the hold is created.
              </p>
              <button className="quiet full" onClick={loadSnapshot}>
                Refresh seat map
              </button>
            </aside>
          </section>
        )}

        {!isOrganizer && view === "checkout" && booking && (
          <>
            <div className="checkout-heading">
              <button className="back-link" onClick={() => setView("map")}>
                ← Back to Seat Map
              </button>
              <span className="eyebrow">SECURE TICKET CHECKOUT</span>
              <h1>Checkout</h1>
              <p>Complete your booking securely.</p>
            </div>
            <section className="checkout-layout">
              <div className="panel checkout-card">
                <span className="eyebrow">
                  SECURE CHECKOUT · ORDER #{booking.id}
                </span>
                <h2>
                  {booking.state === "paid"
                    ? "You're going to the show."
                    : booking.state === "refund_pending"
                      ? "Payment received; refund in progress."
                      : booking.state === "expired"
                        ? "Your hold has expired."
                        : "Selected seats"}
                </h2>
                {booking.state === "awaiting_payment" ? (
                  <p className="checkout-hold-note">
                    Your seats are reserved while you complete secure payment.
                  </p>
                ) : null}
                {booking.state === "expired" && (
                  <p className="alert warning">
                    Choose available seats again. No payment was confirmed.
                  </p>
                )}
                {booking.status_reason && (
                  <p className="alert warning">{booking.status_reason}</p>
                )}
                <ul className="booking-seats checkout-seat-chips">
                  {booking.seats.map((seat) => (
                    <li key={seat.label}>
                      <span>
                        {seat.label}
                        <small>{seat.section}</small>
                      </span>
                      <b>{formatBdt(seat.net_price)}</b>
                    </li>
                  ))}
                </ul>
                <h3>Price breakdown</h3>
                <dl className="price-breakdown">
                  <div>
                    <dt>Gross</dt>
                    <dd>{formatBdt(booking.breakdown.gross)}</dd>
                  </div>
                  <div>
                    <dt>Early bird</dt>
                    <dd>−{formatBdt(booking.breakdown.early_bird)}</dd>
                  </div>
                  <div>
                    <dt>Booking discount</dt>
                    <dd>−{formatBdt(booking.breakdown.discount)}</dd>
                  </div>
                  <div>
                    <dt>Service fee</dt>
                    <dd>{formatBdt(booking.breakdown.service_fee)}</dd>
                  </div>
                  <div>
                    <dt>VAT</dt>
                    <dd>{formatBdt(booking.breakdown.vat)}</dd>
                  </div>
                  <div className="total">
                    <dt>Payable</dt>
                    <dd>{formatBdt(booking.breakdown.payable_bdt)}</dd>
                  </div>
                </dl>
              </div>
              <aside className="panel payment-panel">
                <div className="secure-badge" aria-hidden="true">
                  ✓
                </div>
                <h2>
                  {booking.state === "paid"
                    ? "Payment complete"
                    : "Secure & encrypted"}
                </h2>
                <p>
                  {booking.state === "paid"
                    ? "Your payment is confirmed."
                    : "Your payment is protected. This demo never asks for card details."}
                </p>
                {booking.state === "awaiting_payment" && (
                  <div
                    className="countdown-ring"
                    aria-label={`Hold expires in ${timeText}`}
                  >
                    <strong>{timeText}</strong>
                    <span>Hold expires in</span>
                  </div>
                )}
                <span className="eyebrow gateway-label">
                  DEMO PAYMENT GATEWAY
                </span>
                <button
                  className="primary full"
                  disabled={busy || booking.state !== "awaiting_payment"}
                  onClick={() => simulatePayment("succeed")}
                >
                  Succeed
                </button>
                <button
                  className="secondary full"
                  disabled={busy || booking.state !== "awaiting_payment"}
                  onClick={() => simulatePayment("duplicate")}
                >
                  Succeed · send webhook 3×
                </button>
                <button
                  className="secondary full"
                  disabled={busy || booking.state !== "awaiting_payment"}
                  onClick={() => simulatePayment("fail")}
                >
                  Fail payment
                </button>
                <button
                  className="quiet full"
                  disabled={busy || booking.state !== "awaiting_payment"}
                  onClick={() => simulatePayment("late")}
                >
                  Succeed after 9 minutes
                </button>
                <button
                  className="text-button back-button"
                  onClick={() => setView("map")}
                >
                  ← Back to seat map
                </button>
              </aside>
            </section>
          </>
        )}

        {!isOrganizer && view === "bookings" && (
          <>
            <section className="bookings-hero">
              <span className="hero-ticket" aria-hidden="true">
                ✧
              </span>
              <div>
                <span className="eyebrow">YOUR EVENT HISTORY</span>
                <h1>My Bookings</h1>
                <p>Manage your tickets and upcoming experiences.</p>
              </div>
            </section>
            <section className="panel list-panel">
              <div className="section-title">
                <div>
                  <span className="eyebrow">YOUR TICKETS</span>
                  <h2>My bookings</h2>
                </div>
                <button className="quiet" onClick={loadBookings}>
                  Refresh
                </button>
              </div>
              {bookings.length === 0 ? (
                <div className="empty-state">
                  No bookings yet. Your confirmed tickets will appear here.
                </div>
              ) : (
                bookings.map((item) => (
                  <article className="booking-card" key={item.id}>
                    <div className="booking-card-head">
                      <div>
                        <h3>{item.event_name}</h3>
                        <span>
                          Booking #{item.id} ·{" "}
                          {new Date(item.created_at).toLocaleString()}
                        </span>
                      </div>
                      <b className={`state-pill ${item.state}`}>
                        {item.state.replaceAll("_", " ")}
                      </b>
                    </div>
                    <ul className="booking-seats compact">
                      {item.seats.map((seat) => (
                        <li key={seat.label}>
                          <span>
                            {seat.label}
                            <small>
                              {seat.cancelled ? "Cancelled" : seat.section}
                              {seat.ticket_code
                                ? ` · Ticket ${seat.ticket_code}`
                                : ""}
                            </small>
                          </span>
                          {!seat.cancelled && (
                            <span className="seat-actions">
                              <b>{formatBdt(seat.net_price)}</b>
                              {item.state === "paid" && (
                                <button
                                  className="text-button"
                                  disabled={busy}
                                  onClick={() =>
                                    cancelSeat(item.id, seat.label)
                                  }
                                >
                                  Cancel
                                </button>
                              )}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                    <p className="subtle">
                      Payable {formatBdt(item.breakdown.payable_bdt)}
                      {Number(item.refunded) > 0
                        ? ` · Refunded ${formatBdt(item.refunded)}`
                        : ""}
                    </p>
                  </article>
                ))
              )}
            </section>
          </>
        )}

        {isOrganizer && view === "reports" && (
          <section className="report-layout">
            <div className="panel report-filters">
              <div>
                <label>
                  From
                  <input
                    type="date"
                    value={reportFrom}
                    onChange={(event) => setReportFrom(event.target.value)}
                  />
                </label>
                <label>
                  To
                  <input
                    type="date"
                    value={reportTo}
                    onChange={(event) => setReportTo(event.target.value)}
                  />
                </label>
                <label>
                  Email begins with
                  <input
                    type="search"
                    placeholder="name@example.com"
                    value={reportSearch}
                    onChange={(event) => setReportSearch(event.target.value)}
                  />
                </label>
                <label>
                  Booking state
                  <select
                    value={reportState}
                    onChange={(event) => setReportState(event.target.value)}
                  >
                    <option value="">All states</option>
                    <option value="paid">Paid</option>
                    <option value="awaiting_payment">Awaiting payment</option>
                    <option value="payment_failed">Payment failed</option>
                    <option value="expired">Expired</option>
                    <option value="refund_pending">Refund pending</option>
                    <option value="amount_mismatch">Amount mismatch</option>
                  </select>
                </label>
              </div>
              <button
                className="primary"
                disabled={busy}
                onClick={() => loadReport()}
              >
                {busy ? "Loading…" : "Run report"}
              </button>
            </div>
            {report ? (
              <>
                <div className="metric-grid">
                  <article className="panel metric revenue-metric">
                    <span className="metric-icon">৳</span>
                    <span>TOTAL REVENUE</span>
                    <strong>{formatBdt(reportRevenue)}</strong>
                    <small>Paid bookings · selected dates</small>
                  </article>
                  <article className="panel metric booking-metric">
                    <span className="metric-icon">▣</span>
                    <span>TOTAL BOOKINGS</span>
                    <strong>{reportBookings.toLocaleString("en-BD")}</strong>
                    <small>Across {report.daily.length} business days</small>
                  </article>
                  <article className="panel metric occupancy-metric">
                    <span className="metric-icon">◉</span>
                    <span>OCCUPANCY</span>
                    <strong>{reportOccupancy.toFixed(2)}%</strong>
                    <small>
                      {reportSold.toLocaleString("en-BD")} seats sold
                    </small>
                  </article>
                  <article className="panel metric refund-metric">
                    <span className="metric-icon">↻</span>
                    <span>REFUNDS PAID</span>
                    <strong>
                      {formatBdt(report.refunds_paid_poisha / 100)}
                    </strong>
                    <small>Completed refunds</small>
                  </article>
                </div>
                <div className="dashboard-charts">
                  <article className="panel chart-panel">
                    <div className="section-title">
                      <div>
                        <span className="eyebrow">PERFORMANCE</span>
                        <h2>Revenue overview</h2>
                      </div>
                      <span className="chart-caption">BDT · daily</span>
                    </div>
                    {chartPoints.length ? (
                      <div className="revenue-chart">
                        <div className="chart-y-labels">
                          <span>{formatBdt(chartMax)}</span>
                          <span>{formatBdt(chartMax / 2)}</span>
                          <span>৳0</span>
                        </div>
                        <svg
                          viewBox="0 0 100 100"
                          preserveAspectRatio="none"
                          role="img"
                          aria-label={`Daily revenue trend over ${chartPoints.length} days`}
                        >
                          <defs>
                            <linearGradient
                              id="revenue-fill"
                              x1="0"
                              x2="0"
                              y1="0"
                              y2="1"
                            >
                              <stop
                                offset="0%"
                                stopColor="#854cff"
                                stopOpacity=".3"
                              />
                              <stop
                                offset="100%"
                                stopColor="#854cff"
                                stopOpacity=".02"
                              />
                            </linearGradient>
                          </defs>
                          <path
                            d={`M ${chartLine.split(" ").join(" L ")} L 100,100 L 0,100 Z`}
                            fill="url(#revenue-fill)"
                          />
                          <polyline
                            points={chartLine}
                            fill="none"
                            stroke="#7945ff"
                            strokeWidth="1.5"
                            vectorEffect="non-scaling-stroke"
                          />
                        </svg>
                        <div className="chart-x-labels">
                          <span>{chartPoints[0]?.date.slice(5)}</span>
                          <span>
                            {chartPoints[
                              Math.floor(chartPoints.length / 2)
                            ]?.date.slice(5)}
                          </span>
                          <span>{chartPoints.at(-1)?.date.slice(5)}</span>
                        </div>
                      </div>
                    ) : (
                      <div className="empty-state">
                        Revenue will appear when paid bookings are in this date
                        range.
                      </div>
                    )}
                  </article>
                  <article className="panel chart-panel section-chart-panel">
                    <div className="section-title">
                      <div>
                        <span className="eyebrow">VENUE MIX</span>
                        <h2>Sales by section</h2>
                      </div>
                    </div>
                    {report.sections.length ? (
                      <>
                        <div className="section-chart-content">
                          <div
                            className="donut-chart"
                            role="img"
                            aria-label={report.sections
                              .map(
                                (section) =>
                                  `${section.name}: ${section.sold} sold`,
                              )
                              .join(", ")}
                            style={{
                              background: `conic-gradient(${report.sections
                                .map((section, index) => {
                                  const start = reportSold
                                    ? (report.sections
                                        .slice(0, index)
                                        .reduce(
                                          (sum, item) => sum + item.sold,
                                          0,
                                        ) /
                                        reportSold) *
                                      100
                                    : 0;
                                  const end = reportSold
                                    ? start + (section.sold / reportSold) * 100
                                    : 0;
                                  return `${sectionColors[index % sectionColors.length]} ${start}% ${end}%`;
                                })
                                .join(", ")})`,
                            }}
                          >
                            <span>
                              {reportSold}
                              <small>sold</small>
                            </span>
                          </div>
                          <div className="section-chart-legend">
                            {report.sections.map((section, index) => (
                              <div key={section.code}>
                                <i
                                  style={{
                                    background:
                                      sectionColors[
                                        index % sectionColors.length
                                      ],
                                  }}
                                />
                                <span>{section.name}</span>
                                <b>{section.sold}</b>
                              </div>
                            ))}
                          </div>
                        </div>
                      </>
                    ) : (
                      <div className="empty-state">
                        No sections found for this event.
                      </div>
                    )}
                  </article>
                </div>
                <div className="panel table-panel">
                  <h2>Revenue by business day · Asia/Dhaka</h2>
                  {report.daily.length === 0 ? (
                    <div className="empty-state">No days in this range.</div>
                  ) : (
                    <div className="table-scroll">
                      <table>
                        <thead>
                          <tr>
                            <th>Date</th>
                            <th>Bookings</th>
                            <th>Revenue</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.daily.map((row) => (
                            <tr key={row.date}>
                              <td>{row.date}</td>
                              <td>{row.bookings}</td>
                              <td>{formatBdt(row.revenue_bdt)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
                <div className="panel table-panel">
                  <h2>Seat occupancy by section</h2>
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>Section</th>
                          <th>Sold / capacity</th>
                          <th>Occupancy</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.sections.map((row) => (
                          <tr key={row.code}>
                            <td>{row.name}</td>
                            <td>
                              {row.sold} / {row.capacity}
                            </td>
                            <td>{row.occupancy_percent.toFixed(2)}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
                <div className="panel table-panel">
                  <h2>Bookings</h2>
                  {report.bookings.length === 0 ? (
                    <div className="empty-state">No matching bookings.</div>
                  ) : (
                    <div className="table-scroll">
                      <table>
                        <thead>
                          <tr>
                            <th>Booking</th>
                            <th>Email</th>
                            <th>State / reason</th>
                            <th>Created</th>
                            <th>Payable</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.bookings.map((row) => (
                            <tr key={row.id}>
                              <td>#{row.id}</td>
                              <td>{row.email}</td>
                              <td>
                                {row.state}
                                {row.reason ? ` · ${row.reason}` : ""}
                              </td>
                              <td>
                                {new Date(row.created_at).toLocaleString()}
                              </td>
                              <td>{formatBdt(row.payable_bdt)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {report.next_cursor && (
                    <button
                      className="quiet"
                      disabled={busy}
                      onClick={() =>
                        loadReport(report.next_cursor ?? undefined)
                      }
                    >
                      Load next page
                    </button>
                  )}
                </div>
                <p className="subtle tiny">
                  Booking results use cursor pagination. Refine the date or
                  email filter to continue through large datasets.
                </p>
              </>
            ) : (
              <div className="panel empty-state">
                Choose a date range and run a report.
              </div>
            )}
          </section>
        )}
      </main>
      <footer>
        WINTERSTAGE · Seat state refreshes automatically after reconnect.
      </footer>
    </div>
  );
}
