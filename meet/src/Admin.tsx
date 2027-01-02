import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { Brand, Icon } from "./icons";
import { InstallButton, isInstalledApp } from "./install";

type RoomInfo = {
  id: string;
  title: string;
  createdAt: string;
  teacherUrl: string;
  studentUrl: string;
  fallbackUrl: string | null;
  online: number;
  feedback: { count: number; average: number | null; comments: { name: string; score: number; comment: string }[]; quality: any[] };
};

const when = (iso: string) => {
  const d = new Date(iso);
  const oy = ["yan", "fev", "mar", "apr", "may", "iyun", "iyul", "avg", "sen", "okt", "noy", "dek"][d.getMonth()];
  return `${d.getDate()}-${oy}, ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

export function Admin() {
  const [key, setKey] = useState(() => localStorage.getItem("meet-admin") || "");
  const [authed, setAuthed] = useState(false);
  const [livekit, setLivekit] = useState(true);
  const [rooms, setRooms] = useState<RoomInfo[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [zoom, setZoom] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [toast, setToast] = useState("");
  const h = { "x-admin-key": key };

  const load = () => api<{ rooms: RoomInfo[] }>("/api/admin/rooms", undefined, h).then((r) => setRooms(r.rooms));
  const login = async () => {
    setErr("");
    try {
      const r = await api("/api/admin/check", {}, h);
      localStorage.setItem("meet-admin", key);
      setLivekit(r.livekit);
      setAuthed(true);
      await load();
    } catch (e: any) {
      setErr(e.message);
    }
  };
  useEffect(() => {
    if (key) login();
  }, []);
  // Ro'yxatdagi "darsda N kishi" belgilarini yangilab turamiz.
  useEffect(() => {
    if (!authed) return;
    const id = setInterval(() => load().catch(() => undefined), 20_000);
    return () => clearInterval(id);
  }, [authed]);
  const say = (t: string) => {
    setToast(t);
    setTimeout(() => setToast(""), 2200);
  };

  const create = async () => {
    if (busyRef.current) return; // ikki marta bosilsa ham bitta xona ochiladi
    busyRef.current = true;
    setErr("");
    setBusy(true);
    try {
      await api("/api/admin/rooms", { title: title.trim() || "Dars", fallbackUrl: zoom }, h);
      setTitle("");
      setZoom("");
      setCreating(false);
      await load();
      say("Xona ochildi");
    } catch (e: any) {
      setErr(e.message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (!authed)
    return (
      <div className="page center">
        <div className="card narrow hero-card">
          <Brand size={44} sub="Admin paneli" />
          <input className="input" type="password" placeholder="Admin paroli" value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === "Enter" && login()} />
          <button className="btn primary wide" onClick={login}>Kirish</button>
          {err && <p className="error">{err}</p>}
        </div>
      </div>
    );

  const list = (rooms || []).filter((r) => !q.trim() || r.title.toLowerCase().includes(q.trim().toLowerCase()));
  const liveNow = (rooms || []).filter((r) => r.online > 0).length;

  return (
    <div className="page">
      <div className="wrap admin">
        <div className="admin-head">
          <Brand size={42} sub="Admin paneli" />
          <span className="row">
            <InstallButton compact />
          </span>
        </div>

        <div className="admin-title">
          <div>
            <h1>Dars xonalari</h1>
            <span className="muted small">{rooms?.length ?? 0} ta xona{liveNow ? ` · ${liveNow} tasida hozir dars ketyapti` : ""}</span>
          </div>
          {!creating && (
            <button className="btn primary btn3d" onClick={() => setCreating(true)}>+ Yangi xona</button>
          )}
        </div>
        {!livekit && <p className="error">LiveKit kalitlari hali kiritilmagan — xona ochiladi, lekin darsga kirib bo‘lmaydi.</p>}

        {creating && (
          <div className="card col create-card">
            <div className="row between">
              <b>Yangi xona</b>
              <button className="icon-btn" onClick={() => setCreating(false)} aria-label="Yopish"><Icon name="close" tone="slate" size={14} flat /></button>
            </div>
            <input className="input" autoFocus placeholder="Dars nomi (masalan: A1 guruh — 5-dars)" value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
            <input className="input" placeholder="Zaxira Zoom havolasi (ixtiyoriy)" value={zoom} onChange={(e) => setZoom(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
            <button className="btn primary" disabled={busy} onClick={create}>{busy ? "Ochilmoqda…" : "Xona ochish"}</button>
            <p className="muted small">Zaxira Zoom bo‘lsa, sifat yomonlashganda bitta tugma bilan hammani Zoom’ga o‘tkazasiz.</p>
          </div>
        )}
        {err && <p className="error">{err}</p>}

        {(rooms?.length || 0) > 5 && (
          <input className="input search" placeholder="Xonani qidirish…" value={q} onChange={(e) => setQ(e.target.value)} />
        )}

        {rooms === null && <p className="muted">Yuklanmoqda…</p>}
        {rooms?.length === 0 && !creating && (
          <div className="card empty-card">
            <Icon name="people" tone="teal" size={48} />
            <p className="muted">Hali xona yo‘q. «+ Yangi xona» tugmasini bosing.</p>
          </div>
        )}

        <div className="room-list">
          {list.map((r) => (
            <RoomRow key={r.id} r={r} h={h} onChanged={load} say={say} />
          ))}
        </div>
        {toast && <div className="admin-toast">{toast}</div>}
      </div>
    </div>
  );
}

/** Bitta xona: ixcham qator + "Batafsil" ochilganda havolalar, Zoom, kuzatuv, baholar, o'chirish. */
function RoomRow({ r, h, onChanged, say }: { r: RoomInfo; h: Record<string, string>; onChanged: () => Promise<void>; say: (t: string) => void }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(r.title);
  const copy = async (text: string, msg: string) => {
    await navigator.clipboard.writeText(text).catch(() => undefined);
    say(msg);
  };
  const rename = async () => {
    const t = name.trim();
    if (!t || t === r.title) return setEditing(false);
    await api(`/api/admin/rooms/${r.id}`, { title: t }, h).catch((e) => alert(e.message));
    setEditing(false);
    await onChanged();
  };
  const remove = async () => {
    if (!confirm(`«${r.title}» xonasi o‘chirilsinmi?${r.online ? "\nHozir darsda " + r.online + " kishi bor — dars yakunlanadi." : ""}\nUning havolalari ishlamay qoladi.`)) return;
    await api(`/api/admin/rooms/${r.id}`, undefined, h, "DELETE").catch((e) => alert(e.message));
    say("Xona o‘chirildi");
    await onChanged();
  };
  return (
    <div className={"room-row" + (open ? " open" : "") + (r.online ? " is-live" : "")}>
      <div className="room-main">
        <div className="room-info">
          {editing ? (
            <input className="input small-input" autoFocus value={name} maxLength={100} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") rename(); if (e.key === "Escape") setEditing(false); }} onBlur={rename} />
          ) : (
            <b className="room-title" onClick={() => setEditing(true)} title="Nomini o‘zgartirish uchun bosing">{r.title}</b>
          )}
          <span className="room-meta">
            {r.online > 0 && <span className="live-badge"><i /> Jonli · {r.online} kishi</span>}
            <span>{when(r.createdAt)}</span>
            {r.feedback.average != null && <span>★ {r.feedback.average} ({r.feedback.count})</span>}
            {r.fallbackUrl && <span>Zoom zaxira ✓</span>}
          </span>
        </div>
        <div className="room-actions">
          <a className="btn primary small" href={r.teacherUrl} target={isInstalledApp() ? undefined : "_blank"}>
            <Icon name="play" tone="slate" size={16} flat /> <span>Boshlash</span>
          </a>
          <button className="btn small" onClick={() => copy(r.studentUrl, "O‘quvchilar havolasi nusxalandi")}>
            <Icon name="link" tone="cyan" size={16} flat /> <span className="hide-xs">O‘quvchi havolasi</span><span className="show-xs">Havola</span>
          </button>
          <button className={"icon-btn more-btn" + (open ? " on" : "")} onClick={() => setOpen(!open)} aria-label="Batafsil">
            <Icon name="more" tone="slate" size={16} flat />
          </button>
        </div>
      </div>

      {open && (
        <div className="room-details">
          <div className="detail-links">
            <button className="btn small" onClick={() => copy(r.teacherUrl, "O‘qituvchi havolasi nusxalandi")}>O‘qituvchi havolasini nusxalash</button>
            <button className="btn small" onClick={() => setEditing(true)}>Nomini o‘zgartirish</button>
          </div>
          <FallbackEdit room={r} h={h} onSaved={onChanged} />
          <LivePanel room={r} h={h} />
          <Feedback r={r} />
          <button className="btn small danger del-btn" onClick={remove}>Xonani o‘chirish</button>
        </div>
      )}
    </div>
  );
}

function Feedback({ r }: { r: RoomInfo }) {
  const [show, setShow] = useState(false);
  if (!r.feedback.count && !r.feedback.quality.length) return <p className="muted small">Hali baho va sifat ma’lumoti yo‘q.</p>;
  return (
    <div className="feedback-box">
      <button className="btn small ghost" onClick={() => setShow(!show)}>
        {show ? "▾" : "▸"} Baholar va sifat ({r.feedback.count} ta baho{r.feedback.average != null ? `, o‘rtacha ${r.feedback.average}` : ""})
      </button>
      {show && (
        <>
          {r.feedback.comments.length > 0 && (
            <ul className="comments">
              {r.feedback.comments.map((c, i) => (
                <li key={i}><b>{c.name || "—"}</b> ({c.score}★): {c.comment}</li>
              ))}
            </ul>
          )}
          {r.feedback.quality.length > 0 && (
            <div className="table-scroll">
              <table className="qtable">
                <thead>
                  <tr>
                    <th>Ism</th><th>Qurilma</th><th>Daq.</th><th>Baho</th><th>Ulanish yaxshi</th><th>Yomon/uzilgan</th><th>Qayta ulanish</th><th>Ovoz yo‘qolishi</th><th>Ovoz uzilishi</th><th>Kechikish</th><th>Video qotishi</th>
                  </tr>
                </thead>
                <tbody>
                  {r.feedback.quality.map((q, i) => {
                    const bad = (q.poorPct || 0) + (q.lostPct || 0);
                    return (
                      <tr key={i}>
                        <td>{q.name || "—"}{q.role === "teacher" ? " (o‘q.)" : ""}</td>
                        <td>{q.device}, {q.os}, {q.browser}</td>
                        <td>{q.minutes}</td>
                        <td>{q.score ?? "—"}</td>
                        <td>{(q.excellentPct || 0) + (q.goodPct || 0)}%</td>
                        <td className={bad > 10 ? "bad" : ""}>{bad}%</td>
                        <td className={q.reconnects > 1 ? "bad" : ""}>{q.reconnects}</td>
                        <td className={(q.audioLossPct ?? 0) > 3 ? "bad" : ""}>{q.audioLossPct ?? "—"}%</td>
                        <td className={(q.audioGlitchPct ?? 0) > 3 ? "bad" : ""}>{q.audioGlitchPct ?? "—"}%</td>
                        <td className={(q.rttMs ?? 0) > 250 ? "bad" : ""}>{q.rttMs ?? "—"} ms</td>
                        <td className={q.videoFreezes > 5 ? "bad" : ""}>{q.videoFreezes} ({q.videoFreezeSec} s)</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <p className="muted small">Qizil — e’tibor talab qiladi: yomon ulanish &gt;10%, ovoz yo‘qolishi/uzilishi &gt;3%, kechikish &gt;250 ms.</p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

type Live = {
  online: number; max: number; students: number; micOn: number; camOn: number; screen: boolean; reporting: number; phones: number;
  quality: { excellent: number; good: number; poor: number; lost: number };
  rttMs: number | null; audioLossPct: number | null; audioGlitchPct: number | null; freezesLastMin: number; reconnectsLastMin: number; badListeners: number;
  last5min: { joins: number; joinErrors: number; full: number; clientErrors: number };
};
/** Sinov/dars paytida jonli holat: necha kishi, sifat, xatolar. Ochiq turganda har 5 soniyada yangilanadi. */
function LivePanel({ room, h }: { room: RoomInfo; h: Record<string, string> }) {
  const [open, setOpen] = useState(false);
  const [d, setD] = useState<Live | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    if (!open) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await api<Live>(`/api/admin/rooms/${room.id}/live`, undefined, h);
        if (!stop) { setD(r); setErr(""); }
      } catch (e: any) {
        if (!stop) setErr(e.message);
      }
    };
    tick();
    const id = setInterval(tick, 5000);
    return () => { stop = true; clearInterval(id); };
  }, [open]);
  if (!open) return <button className="btn small live-open" onClick={() => setOpen(true)}><Icon name="signal" tone="green" size={18} flat /> Jonli kuzatuv</button>;
  const bad = (v: number | null, lim: number) => (v != null && v > lim ? " bad" : "");
  return (
    <div className="live">
      <div className="row between">
        <b><i className="live-dot" /> Jonli kuzatuv</b>
        <button className="btn small" onClick={() => setOpen(false)}>Yopish</button>
      </div>
      {err && <p className="error small">{err}</p>}
      {!d ? <p className="muted small">Yuklanmoqda…</p> : (
        <>
          <div className="live-big">
            <span><b>{d.online}</b><small>/ {d.max} onlayn</small></span>
            <span><b>{d.micOn}</b><small>mikrofon</small></span>
            <span><b>{d.camOn}</b><small>kamera</small></span>
            <span><b>{d.screen ? "✓" : "—"}</b><small>ekran</small></span>
          </div>
          <div className="qbar" title="Tinglovchilar ulanish sifati">
            <i className="q1" style={{ width: d.quality.excellent + "%" }} />
            <i className="q2" style={{ width: d.quality.good + "%" }} />
            <i className="q3" style={{ width: d.quality.poor + "%" }} />
            <i className="q4" style={{ width: d.quality.lost + "%" }} />
          </div>
          <p className="small muted">A’lo {d.quality.excellent}% · Yaxshi {d.quality.good}% · Sust {d.quality.poor}% · Uzilgan {d.quality.lost}% — {d.reporting} kishi hisobot bermoqda ({d.phones} telefon)</p>
          <div className="live-grid">
            <span className={bad(d.rttMs, 250)}>Kechikish<b>{d.rttMs ?? "—"} ms</b></span>
            <span className={bad(d.audioLossPct, 2)}>Paket yo‘qolishi<b>{d.audioLossPct ?? "—"}%</b></span>
            <span className={bad(d.audioGlitchPct, 2)}>Ovoz uzilishi<b>{d.audioGlitchPct ?? "—"}%</b></span>
            <span className={bad(d.freezesLastMin, 20)}>Video qotishi (1 daq)<b>{d.freezesLastMin}</b></span>
            <span className={bad(d.reconnectsLastMin, 5)}>Qayta ulanish<b>{d.reconnectsLastMin}</b></span>
            <span className={bad(d.badListeners, 10)}>Muammoli tinglovchi<b>{d.badListeners}</b></span>
          </div>
          <p className="small muted">Oxirgi 5 daqiqa: {d.last5min.joins} ta kirish · {d.last5min.joinErrors} kirish xatosi · {d.last5min.full} «joy yo‘q» · {d.last5min.clientErrors} brauzer xatosi</p>
        </>
      )}
    </div>
  );
}

function FallbackEdit({ room, h, onSaved }: { room: RoomInfo; h: Record<string, string>; onSaved: () => void }) {
  const [v, setV] = useState(room.fallbackUrl || "");
  const [msg, setMsg] = useState("");
  const save = async () => {
    try {
      await api(`/api/admin/rooms/${room.id}`, { fallbackUrl: v }, h);
      setMsg("✓ Saqlandi");
      onSaved();
    } catch (e: any) {
      setMsg(e.message);
    }
    setTimeout(() => setMsg(""), 2500);
  };
  return (
    <div className="row fallback-row">
      <span className="muted small nowrap">Zaxira Zoom</span>
      <input className="input grow" placeholder="https://…zoom.us/j/…" value={v} onChange={(e) => setV(e.target.value)} />
      <button className="btn small" onClick={save}>Saqlash</button>
      {msg && <span className="small">{msg}</span>}
    </div>
  );
}
