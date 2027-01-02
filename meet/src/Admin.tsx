import { useEffect, useState } from "react";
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
  feedback: { count: number; average: number | null; comments: { name: string; score: number; comment: string }[]; quality: any[] };
};

export function Admin() {
  const [key, setKey] = useState(() => localStorage.getItem("meet-admin") || "");
  const [authed, setAuthed] = useState(false);
  const [livekit, setLivekit] = useState(true);
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [title, setTitle] = useState("");
  const [zoom, setZoom] = useState("");
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState("");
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

  const create = async () => {
    setErr("");
    try {
      await api("/api/admin/rooms", { title: title || "Sinov darsi", fallbackUrl: zoom }, h);
      setTitle("");
      setZoom("");
      await load();
    } catch (e: any) {
      setErr(e.message);
    }
  };
  const copy = async (text: string, tag: string) => {
    await navigator.clipboard.writeText(text).catch(() => undefined);
    setCopied(tag);
    setTimeout(() => setCopied(""), 1500);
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

  return (
    <div className="page">
      <div className="wrap">
        <div className="admin-head">
          <Brand size={42} sub="Admin paneli" />
          <span className="row">
            <InstallButton compact />
            <span className="pill">{rooms.length} ta xona</span>
          </span>
        </div>
        <h1 style={{ marginBottom: 14 }}>Dars xonalari</h1>
        {!livekit && <p className="error">LiveKit kalitlari hali kiritilmagan — xona ochiladi, lekin darsga kirib bo‘lmaydi.</p>}
        <div className="card col">
          <input className="input" placeholder="Dars nomi (masalan: A1 — 5-dars sinovi)" value={title} onChange={(e) => setTitle(e.target.value)} />
          <input className="input" placeholder="Zaxira Zoom havolasi (ixtiyoriy, https://…zoom.us/j/…)" value={zoom} onChange={(e) => setZoom(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
          <button className="btn primary btn3d" onClick={create}>Xona ochish</button>
          <p className="muted small">Zaxira havola bo‘lsa, sifat yomonlashganda bitta tugma bilan hammani Zoom’ga o‘tkazasiz.</p>
        </div>
        {err && <p className="error">{err}</p>}
        {rooms.map((r) => (
          <div className="card" key={r.id}>
            <div className="row between">
              <div>
                <h2>{r.title}</h2>
                <span className="muted">{new Date(r.createdAt).toLocaleString("uz-UZ")}</span>
              </div>
              <div className="score">
                {r.feedback.average != null ? <b>{r.feedback.average} / 5</b> : <span className="muted">baho yo‘q</span>}
                <span className="muted">{r.feedback.count} ta baho</span>
              </div>
            </div>
            <div className="row wrap-row">
              <button className="btn" onClick={() => copy(r.teacherUrl, r.id + "t")}>{copied === r.id + "t" ? "✓ Nusxalandi" : "O‘qituvchi havolasi"}</button>
              <button className="btn" onClick={() => copy(r.studentUrl, r.id + "s")}>{copied === r.id + "s" ? "✓ Nusxalandi" : "O‘quvchilar havolasi"}</button>
              <a className="btn primary" href={r.teacherUrl} target={isInstalledApp() ? undefined : "_blank"}><Icon name="play" tone="slate" size={18} flat /> Darsni boshlash</a>
            </div>
            <FallbackEdit room={r} h={h} onSaved={load} />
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
              </div>
            )}
          </div>
        ))}
        <p className="muted small">Qizil — e’tibor talab qiladigan ko‘rsatkich: yomon ulanish &gt;10%, ovoz yo‘qolishi yoki uzilishi &gt;3%, kechikish &gt;250 ms.</p>
      </div>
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
      <span className="muted small nowrap">Zaxira Zoom:</span>
      <input className="input grow" placeholder="https://…zoom.us/j/…" value={v} onChange={(e) => setV(e.target.value)} />
      <button className="btn small" onClick={save}>Saqlash</button>
      {msg && <span className="small">{msg}</span>}
    </div>
  );
}
