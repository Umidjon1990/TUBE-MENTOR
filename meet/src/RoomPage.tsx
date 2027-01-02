import { Component, memo, type CSSProperties, type ReactNode, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  AudioPresets,
  ConnectionQuality,
  ConnectionState,
  DisconnectReason,
  LocalParticipant,
  Participant,
  RemoteParticipant,
  Room,
  RoomEvent,
  ScreenSharePresets,
  Track,
  VideoPresets,
} from "livekit-client";
import { api } from "./api";
import { reportError } from "./report";
import { QualityMeter } from "./quality";
import { LessonRecorder, deleteSaved, downloadSaved, listSaved, mb, recorderSupport, type Saved } from "./recorder";
import { ensurePermission, folderSupported, getFolder, pickFolder } from "./savefolder";
import { InstallButton } from "./install";
import { Brand, Icon, type IconName, type Tone } from "./icons";

type Controls = { locked: boolean; micLock: boolean; camLock: boolean };
type Joined = { url: string; token: string; role: "teacher" | "student"; title: string; identity: string; name: string; fallbackUrl: string | null; shareUrl: string; controls?: Controls };
/** Qurilma belgisi: chiqarilgan o'quvchi shu qurilmadan darhol qayta kira olmasligi uchun. */
const deviceId = () => {
  try {
    let d = localStorage.getItem("umeet-device");
    if (!d) localStorage.setItem("umeet-device", (d = Math.random().toString(36).slice(2) + Date.now().toString(36)));
    return d;
  } catch {
    return "";
  }
};
const SRC_CAMERA = 1;
const SRC_MIC = 2;
/** Server ruxsat bergan manbalar (qulf holati). */
const canUse = (p: Participant, src: number) => {
  const perm: any = (p as any).permissions;
  if (!perm) return true;
  if (!perm.canPublish) return false;
  return !perm.canPublishSources?.length || perm.canPublishSources.includes(src);
};
/** Ovoz sifati: o'qituvchi uchun "studiya" rejimi (shovqin filtri va avto-balandliksiz). */
const studioOn = () => localStorage.getItem("umeet-studio") === "1";
const captureAudio = (studio: boolean) => ({ echoCancellation: true, noiseSuppression: !studio, autoGainControl: !studio });
type Phase = "prejoin" | "joining" | "in" | "rate" | "done";

const roleOf = (p: Participant) => {
  try {
    return JSON.parse(p.metadata || "{}").role === "teacher" ? "teacher" : "student";
  } catch {
    return "student";
  }
};
const initialsOf = (name: string) => (name || "?").split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join("").toUpperCase() || "?";
const hueOf = (s: string) => {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
};

/** Ekran kengligini kuzatadi (telefon / kompyuter ko'rinishi). */
function useMedia(q: string) {
  const [m, setM] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const on = () => setM(mq.matches);
    mq.addEventListener?.("change", on);
    return () => mq.removeEventListener?.("change", on);
  }, [q]);
  return m;
}

export function RoomPage({ roomId, linkKey }: { roomId: string; linkKey: string }) {
  const [phase, setPhase] = useState<Phase>("prejoin");
  const [name, setName] = useState(() => localStorage.getItem("meet-name") || "");
  const [err, setErr] = useState("");
  const [joined, setJoined] = useState<Joined | null>(null);
  const [room, setRoom] = useState<Room | null>(null);
  const meter = useRef<QualityMeter | null>(null);
  const reported = useRef(false);
  const [endNote, setEndNote] = useState("");
  const [info, setInfo] = useState<{ title: string; fallbackUrl: string | null } | null>(null);
  useEffect(() => {
    api(`/api/room/${roomId}/info?k=${encodeURIComponent(linkKey)}`).then(setInfo).catch((e) => setErr(e.message));
  }, []);

  const join = async () => {
    setErr("");
    if (!name.trim()) return setErr("Ismingizni yozing");
    localStorage.setItem("meet-name", name.trim());
    setPhase("joining");
    try {
      const j = await api<Joined>("/api/join", { room: roomId, key: linkKey, name: name.trim(), device: deviceId() });
      const teacher = j.role === "teacher";
      const r = new Room({
        adaptiveStream: true,
        dynacast: true,
        disconnectOnPageLeave: true,
        audioCaptureDefaults: captureAudio(teacher && studioOn()),
        videoCaptureDefaults: { resolution: (teacher ? VideoPresets.h720 : VideoPresets.h360).resolution },
        publishDefaults: {
          videoEncoding: (teacher ? VideoPresets.h720 : VideoPresets.h360).encoding,
          videoSimulcastLayers: teacher ? [VideoPresets.h180, VideoPresets.h360] : [VideoPresets.h180],
          // PDF va slaydlar uchun: yuqori aniqlik, kam kadr — matn tiniq chiqadi.
          screenShareEncoding: { maxBitrate: 2_500_000, maxFramerate: 15 },
          // Ikkinchi qatlam ham 15 kadr/s: aks holda ekrani kichik o'quvchilar 5 kadr/s (qotgandek) ko'rardi.
          screenShareSimulcastLayers: [ScreenSharePresets.h720fps15],
          // O'qituvchi: 64 kbit/s — arabcha ع ح ق ص tovushlari aniq eshitiladi. O'quvchi: nutq sifati yetarli.
          audioPreset: teacher ? { maxBitrate: 64_000 } : AudioPresets.speech,
          dtx: true,
          red: true,
        },
      });
      await r.connect(j.url, j.token);
      await r.startAudio().catch(() => undefined);
      meter.current = new QualityMeter(r);
      if (teacher) {
        await r.localParticipant.setMicrophoneEnabled(true).catch(() => undefined);
        await r.localParticipant.setCameraEnabled(true).catch(() => undefined);
      }
      setJoined(j);
      setRoom(r);
      leftRef.current = false;
      setPhase("in");
    } catch (e: any) {
      // Server javobi (masalan "Xona topilmadi") bo'lsa — o'shani, aks holda tarmoq xatosi.
      const full = /full|max.?participants|limit/i.test(String(e?.message || ""));
      setErr(e?.fromServer ? e.message : full ? "Darsda bo‘sh joy qolmadi. Birozdan keyin qayta urinib ko‘ring" : "Ulanib bo‘lmadi. Internetni tekshirib, qayta urinib ko‘ring");
      reportError(e, "join");
      setPhase("prejoin");
    }
  };

  const sendQualityBeacon = async () => {
    if (reported.current || !meter.current) return;
    reported.current = true;
    const quality = await meter.current.report();
    navigator.sendBeacon?.("/api/quality", new Blob([JSON.stringify({ room: roomId, key: linkKey, name, quality })], { type: "text/plain" }));
  };
  useEffect(() => {
    const onHide = () => {
      if (phase === "in" || phase === "rate") sendQualityBeacon();
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, [phase]);

  const leftRef = useRef(false);
  const leave = async (note = "") => {
    // Bir necha manbadan (server signali, tugma, uzilish) kelsa ham faqat bir marta ishlaydi.
    if (leftRef.current) return;
    leftRef.current = true;
    meter.current?.stop();
    await room?.disconnect().catch(() => undefined);
    setEndNote(note);
    setPhase("rate");
  };

  if (phase === "in" && room && joined) return <Classroom room={room} me={joined} roomId={roomId} linkKey={linkKey} onLeave={leave} meter={meter.current} />;
  if (phase === "rate")
    return (
      <Rating
        note={endNote}
        onSend={async (score, comment) => {
          const quality = meter.current ? await meter.current.report() : null;
          reported.current = true;
          await api("/api/feedback", { room: roomId, key: linkKey, name, score, comment, quality }).catch(() => undefined);
          setPhase("done");
        }}
      />
    );
  if (phase === "done")
    return (
      <div className="page center">
        <div className="card narrow hero-card">
          <div className="hero-icon"><Icon name="check" tone="green" size={56} /></div>
          <h1>Rahmat!</h1>
          <p className="muted">Bahoingiz qabul qilindi. U bizga dars sifatini yaxshilashga yordam beradi.</p>
          <button className="btn wide" onClick={() => location.reload()}>Darsga qayta kirish</button>
        </div>
      </div>
    );

  return (
    <div className="page center">
      <div className="card narrow hero-card">
        <Brand size={44} sub="Jonli dars xonasi" />
        <div className="lesson-title">
          <span className="eyebrow">Dars</span>
          <h1>{info?.title || "Jonli dars"}</h1>
        </div>
        <InAppBrowserNotice />
        <label className="label" htmlFor="nm">Ismingiz</label>
        <input id="nm" className="input big" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && join()} placeholder="Ism va familiya" autoComplete="name" />
        <button className="btn primary wide big btn3d" disabled={phase === "joining"} onClick={join}>
          {phase === "joining" ? <><span className="spinner" /> Ulanmoqda…</> : <>Darsga kirish</>}
        </button>
        {err && <p className="error">{err}</p>}
        {info?.fallbackUrl && (
          <a className={"btn wide " + (err ? "primary" : "ghost")} href={info.fallbackUrl} target="_blank" rel="noopener">
            {err ? "Zoom orqali darsga kirish" : "Ulanib bo‘lmayaptimi? Zoom orqali kiring"}
          </a>
        )}
        <MicTest />
        <p className="muted small center-text">Kirganingizda mikrofoningiz o‘chiq bo‘ladi. O‘qituvchi so‘z berganda yoqiladi.</p>
        <SavedRecordings />
      </div>
    </div>
  );
}

/** Telegram/Instagram ichidagi brauzerda mikrofon ishlamasligi mumkin — haqiqiy brauzerda ochishni taklif qiladi. */
function InAppBrowserNotice() {
  const ua = navigator.userAgent;
  const w = window as any;
  const telegram = !!w.TelegramWebviewProxy || /Telegram/i.test(ua);
  const other = /Instagram|FBAN|FBAV|FB_IAB|Line\/|; wv\)/i.test(ua);
  const ios = /iPhone|iPad|iPod/i.test(ua);
  const iosWebView = ios && !/Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);
  const [copied, setCopied] = useState(false);
  if (!telegram && !other && !iosWebView) return null;
  const url = location.href;
  const openOut = ios ? `x-safari-${url}` : `intent://${url.replace(/^https?:\/\//, "")}#Intent;scheme=https;package=com.android.chrome;end`;
  return (
    <div className="inapp">
      <b>{telegram ? "Havola Telegram ichida ochildi" : "Havola ilova ichida ochildi"}</b>
      <span className="small">Bu yerda mikrofon va ovoz ishlamasligi mumkin. Darsni {ios ? "Safari" : "Chrome"} brauzerida oching.</span>
      <div className="row">
        <a className="btn primary small grow" href={openOut}>{ios ? "Safari’da ochish" : "Chrome’da ochish"}</a>
        <button className="btn small grow" onClick={async () => { await navigator.clipboard?.writeText(url).catch(() => undefined); setCopied(true); }}>{copied ? "✓ Nusxalandi" : "Havolani nusxalash"}</button>
      </div>
      <span className="small muted">{ios ? "Tugma ishlamasa: pastdagi «⋯» yoki kompas belgisi → «Safari’da ochish»." : "Tugma ishlamasa: yuqoridagi «⋮» → «Brauzerda ochish»."}</span>
    </div>
  );
}

/** Kirishdan oldin: mikrofon ishlayaptimi (daraja ko'rsatkichi) va karnay eshitilyaptimi (sinov ovozi). */
function MicTest() {
  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState(0);
  const [err, setErr] = useState("");
  const stop = useRef<() => void>(() => undefined);
  useEffect(() => () => stop.current(), []);
  const start = async () => {
    setErr("");
    setOpen(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = new AudioContext();
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Uint8Array(an.fftSize);
      let raf = 0;
      let last = 0;
      const loop = (t: number) => {
        raf = requestAnimationFrame(loop);
        if (t - last < 80) return; // sekundiga ~12 marta — yengil
        last = t;
        an.getByteTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
        setLevel(Math.min(1, peak / 60));
      };
      raf = requestAnimationFrame(loop);
      stop.current = () => {
        cancelAnimationFrame(raf);
        stream.getTracks().forEach((t) => t.stop());
        ctx.close().catch(() => undefined);
      };
    } catch {
      setErr("Mikrofonga ruxsat berilmadi. Brauzer sozlamasida ruxsat bering.");
    }
  };
  const beep = () => {
    const ctx = new AudioContext();
    [523, 659, 784].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + i * 0.18 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.18 + 0.16);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.18);
      o.stop(ctx.currentTime + i * 0.18 + 0.18);
    });
    setTimeout(() => ctx.close().catch(() => undefined), 1000);
  };
  const close = () => {
    stop.current();
    stop.current = () => undefined;
    setOpen(false);
    setLevel(0);
  };
  if (!open)
    return (
      <button className="btn ghost wide small" onClick={start}>
        <Icon name="headset" tone="blue" size={18} flat /> Mikrofon va ovozni tekshirish
      </button>
    );
  return (
    <div className="mictest">
      <div className="row between">
        <b>Ovoz tekshiruvi</b>
        <button className="icon-btn" onClick={close} aria-label="Yopish"><Icon name="close" tone="slate" size={14} flat /></button>
      </div>
      {err ? (
        <p className="error small">{err}</p>
      ) : (
        <>
          <span className="small muted">Gapiring — chiziq harakatlansa, mikrofon ishlayapti:</span>
          <div className="meter"><i style={{ transform: `scaleX(${level})` }} /></div>
        </>
      )}
      <button className="btn small wide" onClick={beep}><Icon name="speaker" tone="blue" size={18} flat /> Karnayni sinash (ovoz chiqadi)</button>
    </div>
  );
}

/** Brauzer xotirasida qolgan yozuvlar (masalan, sahifa yopilib qolgan bo'lsa). Faqat ular bor bo'lsa ko'rinadi. */
function SavedRecordings() {
  const [list, setList] = useState<{ name: string; size: number; modified: number }[]>([]);
  const load = () => listSaved().then(setList).catch(() => setList([]));
  useEffect(() => {
    load();
  }, []);
  if (!list.length) return null;
  return (
    <div className="saved">
      <b>Saqlangan dars yozuvlari</b>
      {list.map((f) => (
        <div className="row between" key={f.name}>
          <span className="small">{f.name} · {mb(f.size)}</span>
          <span className="row">
            <button className="btn small" onClick={() => downloadSaved(f.name)}>Yuklab olish</button>
            <button className="btn small danger" onClick={async () => { if (confirm("Yozuv o‘chirilsinmi?")) { await deleteSaved(f.name); load(); } }}>O‘chirish</button>
          </span>
        </div>
      ))}
    </div>
  );
}

/* ====================== Dars xonasi ====================== */
type Chat = { from: string; text: string; at: number; mine?: boolean; teacher?: boolean };
type Question = { id: string; from: string; fromId: string; text: string; at: number; voters: string[]; answered: boolean };
type Tab = "chat" | "questions" | "people" | "teacher" | "devices" | "menu";

function Classroom({ room, me, roomId, linkKey, onLeave, meter }: { room: Room; me: Joined; roomId: string; linkKey: string; onLeave: (note?: string) => void; meter: QualityMeter | null }) {
  const [, tick] = useReducer((x) => x + 1, 0);
  const teacher = me.role === "teacher";
  const mobile = useMedia("(max-width: 760px)");
  const phoneLand = useMedia("(max-height: 520px) and (orientation: landscape) and (pointer: coarse)");
  // Telefonda ekran ulashilganda chat/savollar ekran ostida doim ochiq turadi.
  const [inlineTab, setInlineTab] = useState<"chat" | "questions">("chat");
  const seenRef = useRef({ chat: false, questions: false });
  const [panel, setPanel] = useState<Tab | "">("");
  const [chat, setChat] = useState<Chat[]>([]);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [pinned, setPinned] = useState<string | null>(null);
  const [unread, setUnread] = useState(0);
  const [unseenQ, setUnseenQ] = useState(0);
  const [hands, setHands] = useState<Record<string, boolean>>({});
  const [myHand, setMyHand] = useState(false);
  const [toasts, setToasts] = useState<{ id: number; text: string; icon?: IconName; tone?: Tone }[]>([]);
  const [qa, setQa] = useState(false);
  const [busy, setBusy] = useState("");
  const [fallback, setFallback] = useState<string | null>(null);
  const [ctl, setCtl] = useState<Controls>(me.controls || { locked: false, micLock: false, camLock: false });
  const [teacherRec, setTeacherRec] = useState<"idle" | "recording" | "paused" | "saving">("idle");
  const [sharePick, setSharePick] = useState(false);
  const [studio, setStudio] = useState(() => teacher && studioOn());
  const recorder = useMemo(() => (teacher ? new LessonRecorder() : null), [teacher]);
  const [startedAt] = useState(Date.now());
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const myHandRef = useRef(myHand);
  myHandRef.current = myHand;
  // Kechikib kirganlarga yuborish uchun (o'qituvchida) — hodisa ishlovchilari eski holatni ko'rmasin.
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const qRef = useRef(questions);
  qRef.current = questions;
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;

  const toast = (text: string, icon?: IconName, tone?: Tone) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, icon, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  };

  const send = (topic: string, data: object, to?: string[]) =>
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(data)), { reliable: true, topic, ...(to ? { destinationIdentities: to } : {}) }).catch(() => undefined);
  /** Katta ro'yxatni kichik paketlarga bo'lib yuboradi (data kanali cheklovi). */
  const sendChunks = (topic: string, items: object[], to: string[]) => {
    let batch: object[] = [];
    let size = 0;
    for (const it of items) {
      const s = JSON.stringify(it).length;
      if (batch.length && size + s > 9000) {
        send(topic, { items: batch }, to);
        batch = [];
        size = 0;
      }
      batch.push(it);
      size += s;
    }
    if (batch.length) send(topic, { items: batch }, to);
  };

  const upsertQuestion = (q: Question) =>
    setQuestions((list) => (list.some((x) => x.id === q.id) ? list : [...list.slice(-99), q]));

  useEffect(() => {
    if (recorder) recorder.onChange = tick;
    const audioBox = document.createElement("div");
    audioBox.style.display = "none";
    document.body.appendChild(audioBox);
    const attach = (track: Track) => {
      if (track.kind !== Track.Kind.Audio) return;
      const el = track.attach();
      audioBox.appendChild(el);
    };
    for (const p of room.remoteParticipants.values()) for (const pub of p.trackPublications.values()) if (pub.track) attach(pub.track);

    const onData = (payload: Uint8Array, p?: RemoteParticipant, _k?: unknown, topic?: string) => {
      let msg: any;
      try {
        msg = JSON.parse(new TextDecoder().decode(payload));
      } catch {
        return;
      }
      if (topic === "cmd" && !p) {
        // Faqat serverdan (o'qituvchi so'rovi tekshirilgan) kelgan buyruqlar.
        if (msg.type === "ended") return onLeave("O‘qituvchi darsni yakunladi");
        if (msg.type === "fallback" && typeof msg.url === "string" && /^https:\/\//.test(msg.url)) return setFallback(msg.url);
        if (msg.type === "controls") {
          setCtl({ locked: !!msg.locked, micLock: !!msg.micLock, camLock: !!msg.camLock });
          return tick();
        }
        if (msg.type === "removed") return onLeave("O‘qituvchi sizni darsdan chiqardi");
        if (teacher) return;
        if (msg.type === "muted-all") toast("O‘qituvchi barcha mikrofonlarni o‘chirdi", "micOff", "red");
        if (msg.type === "unmute-all" || msg.type === "unmute-you") {
          room.localParticipant
            .setMicrophoneEnabled(true)
            .then(() => toast(msg.type === "unmute-all" ? "Savol-javob: mikrofoningiz yoqildi" : "O‘qituvchi sizga so‘z berdi — mikrofon yoqildi", "mic", "green"))
            .catch(() => toast("Mikrofonga ruxsat bering (brauzer sozlamasida)", "micOff", "red"));
          // Qo'l tushirilganini boshqalarga ham yuboramiz (aks holda ularda ✋ qolib ketardi).
          if (myHandRef.current) send("hand", { up: false });
          setMyHand(false);
        }
        return;
      }
      if (!p) return;
      const fromTeacher = roleOf(p) === "teacher";
      if (topic === "rec" && fromTeacher && typeof msg.state === "string") setTeacherRec(msg.state);
      if (topic === "chat" && typeof msg.text === "string") {
        setChat((c) => [...c.slice(-199), { from: p.name || "—", text: msg.text.slice(0, 1000), at: Date.now(), teacher: fromTeacher }]);
        if (!seenRef.current.chat) setUnread((u) => u + 1);
      }
      if (topic === "hand") {
        setHands((h) => ({ ...h, [p.identity]: !!msg.up }));
        if (teacher && msg.up) toast(`${p.name} qo‘l ko‘tardi`, "hand", "amber");
      }
      if (topic === "q" && typeof msg.id === "string" && typeof msg.text === "string") {
        upsertQuestion({ id: msg.id.slice(0, 64), from: p.name || "—", fromId: p.identity, text: msg.text.slice(0, 300), at: Date.now(), voters: [], answered: false });
        if (!seenRef.current.questions) setUnseenQ((n) => n + 1);
        if (teacher) toast(`Yangi savol: ${p.name}`, "question", "amber");
      }
      if (topic === "qv" && typeof msg.id === "string")
        setQuestions((list) => list.map((q) => (q.id === msg.id && !q.voters.includes(p.identity) ? { ...q, voters: [...q.voters, p.identity] } : q)));
      // Quyidagilarni faqat o'qituvchidan qabul qilamiz (rol server bergan tokenda).
      if (topic === "qs" && fromTeacher && typeof msg.id === "string") {
        if (typeof msg.answered === "boolean") setQuestions((list) => list.map((q) => (q.id === msg.id ? { ...q, answered: msg.answered } : q)));
        if (msg.pinned === true) setPinned(msg.id);
        if (msg.pinned === false) setPinned((x) => (x === msg.id ? null : x));
      }
      if (topic === "sync-q" && fromTeacher && Array.isArray(msg.items))
        setQuestions((list) => {
          const have = new Set(list.map((q) => q.id));
          const add = msg.items.filter((q: any) => q && typeof q.id === "string" && typeof q.text === "string" && !have.has(q.id));
          return [...list, ...add.map((q: any) => ({ ...q, voters: Array.isArray(q.voters) ? q.voters : [] }))].slice(-100);
        });
      if (topic === "sync-chat" && fromTeacher && Array.isArray(msg.items))
        setChat((c) => (c.length ? c : msg.items.filter((m: any) => m && typeof m.text === "string").map((m: any) => ({ from: String(m.from || "—"), text: m.text.slice(0, 1000), at: m.at || Date.now(), teacher: !!m.teacher }))));
    };
    const onJoin = (p: RemoteParticipant) => {
      tick();
      if (myHandRef.current) send("hand", { up: true }, [p.identity]);
      if (teacher) {
        // Yangi kirganga shu paytgacha bo'lgan chat va savollarni yuboramiz.
        const recent = chatRef.current.slice(-30).map((m) => ({ from: m.mine ? me.name : m.from, text: m.text.slice(0, 500), at: m.at, teacher: m.mine ? true : !!m.teacher }));
        if (recorder && recorder.state !== "idle") send("rec", { state: recorder.state }, [p.identity]);
        if (recent.length) sendChunks("sync-chat", recent, [p.identity]);
        if (qRef.current.length) sendChunks("sync-q", qRef.current.slice(-40), [p.identity]);
        if (pinnedRef.current) send("qs", { id: pinnedRef.current, pinned: true }, [p.identity]);
      }
    };
    const onLeft = (p: RemoteParticipant) => {
      setHands((h) => {
        const n = { ...h };
        delete n[p.identity];
        return n;
      });
      tick();
    };
    const onSub = (t: Track) => {
      attach(t);
      tick();
    };
    const onUnsub = (t: Track) => {
      t.detach().forEach((e) => e.remove());
      tick();
    };
    const onDisc = (reason?: DisconnectReason) => {
      if (reason === DisconnectReason.CLIENT_INITIATED) return;
      onLeave(
        reason === DisconnectReason.ROOM_DELETED ? "O‘qituvchi darsni yakunladi" : reason === DisconnectReason.PARTICIPANT_REMOVED ? "O‘qituvchi sizni darsdan chiqardi" : "Ulanish uzildi",
      );
    };
    const events: [RoomEvent, (...a: any[]) => void][] = [
      [RoomEvent.DataReceived, onData],
      [RoomEvent.ParticipantConnected, onJoin],
      [RoomEvent.ParticipantDisconnected, onLeft],
      [RoomEvent.TrackSubscribed, onSub],
      [RoomEvent.TrackUnsubscribed, onUnsub],
      [RoomEvent.Disconnected, onDisc],
    ];
    for (const ev of [
      RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.TrackPublished, RoomEvent.TrackUnpublished,
      RoomEvent.LocalTrackPublished, RoomEvent.LocalTrackUnpublished, RoomEvent.ActiveSpeakersChanged,
      RoomEvent.ConnectionStateChanged, RoomEvent.ConnectionQualityChanged, RoomEvent.AudioPlaybackStatusChanged,
      RoomEvent.TrackStreamStateChanged, RoomEvent.ActiveDeviceChanged, RoomEvent.ParticipantPermissionsChanged,
    ])
      events.push([ev, tick]);
    for (const [ev, fn] of events) room.on(ev, fn as any);

    // Bu tab ulashilsa, buni aniqlash uchun belgi (Capture Handle). Ulashuvchi uni ko'rib, ulashishni to'xtatadi.
    try {
      (navigator.mediaDevices as any)?.setCaptureHandleConfig?.({ handle: "umeet-room", exposeOrigin: true, permittedOrigins: ["*"] });
    } catch {
      /* qo'llanmasa — jim */
    }
    // Telefon ekrani dars paytida o'chib qolmasin.
    let lock: any;
    (navigator as any).wakeLock?.request("screen").then((l: any) => (lock = l)).catch(() => undefined);
    return () => {
      // Ulanish kutilmaganda uzilsa ham yozuv yo'qolmasin: to'xtatib saqlaymiz.
      if (recorder && recorder.state !== "idle" && recorder.state !== "saving") recorder.stop().catch(() => undefined);
      for (const [ev, fn] of events) room.off(ev, fn as any);
      lock?.release?.().catch(() => undefined);
      audioBox.remove();
    };
  }, [room]);

  // Jonli kuzatuv: har ~30 soniyada ulanish sifatini serverga yuboramiz (300 kishida ham yengil: ~10 so'rov/soniya).
  useEffect(() => {
    if (!meter) return;
    let t: ReturnType<typeof setTimeout>;
    const go = async () => {
      const p = await meter.pulse().catch(() => null);
      if (p) {
        const body = JSON.stringify({ room: roomId, key: linkKey, id: me.identity, ...p });
        if (!navigator.sendBeacon?.("/api/pulse", new Blob([body], { type: "text/plain" })))
          fetch("/api/pulse", { method: "POST", body, headers: { "content-type": "text/plain" }, keepalive: true }).catch(() => undefined);
      }
      t = setTimeout(go, 25_000 + Math.random() * 10_000);
    };
    t = setTimeout(go, 8_000 + Math.random() * 8_000);
    return () => clearTimeout(t);
  }, [meter]);

  /* ---------- Yozuv manbalarini kuzatish (faqat o'qituvchi) ---------- */
  const lp = room.localParticipant;
  const screenTrack = lp.getTrackPublication(Track.Source.ScreenShare)?.track;
  const camPub = lp.getTrackPublication(Track.Source.Camera);
  useEffect(() => {
    if (!recorder || recorder.state === "idle") return;
    const cam = camPub && !camPub.isMuted ? camPub.track?.mediaStreamTrack : undefined;
    recorder.setVideo(screenTrack?.mediaStreamTrack || cam || null);
    const audio = new Map<string, MediaStreamTrack>();
    const mic = lp.getTrackPublication(Track.Source.Microphone)?.track?.mediaStreamTrack;
    if (mic) audio.set("local-mic", mic);
    const sa = lp.getTrackPublication(Track.Source.ScreenShareAudio)?.track?.mediaStreamTrack;
    if (sa) audio.set("local-screen-audio", sa);
    for (const p of room.remoteParticipants.values())
      for (const pub of p.trackPublications.values()) if (pub.kind === Track.Kind.Audio && pub.track) audio.set(pub.trackSid, pub.track.mediaStreamTrack);
    recorder.syncAudio(audio);
  });

  // Yozuv holatini hammaga bildiramiz: o'quvchilar "Dars yozilmoqda" belgisini ko'radi.
  const recState = recorder?.state || "idle";
  useEffect(() => {
    if (teacher) send("rec", { state: recState });
  }, [recState]);

  /* ---------- Amallar ---------- */
  const guard = async (tag: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(tag);
    try {
      await fn();
    } catch (e: any) {
      toast(e?.message || "Bajarib bo‘lmadi", "close", "red");
    } finally {
      setBusy("");
      tick();
    }
  };
  const micLocked = !teacher && !canUse(lp, SRC_MIC);
  const camLocked = !teacher && !canUse(lp, SRC_CAMERA);
  const mic = () => {
    if (micLocked && !lp.isMicrophoneEnabled) return toast("O‘qituvchi mikrofonlarni qulflagan. So‘z olish uchun qo‘l ko‘taring", "hand", "amber");
    return guard("mic", () => lp.setMicrophoneEnabled(!lp.isMicrophoneEnabled).catch(() => Promise.reject(new Error("Mikrofonga ruxsat bering (brauzer sozlamasida)"))));
  };
  const cam = () => {
    if (camLocked && !lp.isCameraEnabled) return toast("O‘qituvchi kameralarni qulflagan", "camOff", "slate");
    return guard("cam", () => lp.setCameraEnabled(!lp.isCameraEnabled).catch(() => Promise.reject(new Error("Kameraga ruxsat bering (brauzer sozlamasida)"))));
  };
  const screen = () => {
    if (lp.isScreenShareEnabled) return guard("screen", () => lp.setScreenShareEnabled(false));
    setSharePick(true);
  };
  const startShare = (mode: "doc" | "video") => {
    setSharePick(false);
    return guard("screen", async () => {
      // Yozuvga chat/savollar tushmasligi uchun: tanlovda faqat oynalar va tablar ("butun ekran" yo'q).
      const md: any = navigator.mediaDevices;
      if (md && !md.__umeet) {
        const orig = md.getDisplayMedia.bind(md);
        md.getDisplayMedia = (o: any = {}) => orig({ ...o, monitorTypeSurfaces: "exclude" });
        md.__umeet = true;
      }
      const video = mode === "video";
      await lp
        .setScreenShareEnabled(
          true,
          {
            audio: true,
            // Hujjat: tiniq matn (15 kadr/s). Video/multfilm: silliq harakat (30 kadr/s).
            contentHint: video ? "motion" : "detail",
            resolution: video ? { width: 1280, height: 720, frameRate: 30 } : { width: 1920, height: 1080, frameRate: 15 },
            selfBrowserSurface: "exclude",
            surfaceSwitching: "include",
            systemAudio: "include",
          },
          video
            ? { screenShareEncoding: { maxBitrate: 3_000_000, maxFramerate: 30 }, screenShareSimulcastLayers: [ScreenSharePresets.h360fps15] }
            : undefined,
        )
        .catch((e) => (e?.name === "NotAllowedError" ? undefined : Promise.reject(new Error("Ekranni ulashib bo‘lmadi"))));
      const st = lp.getTrackPublication(Track.Source.ScreenShare)?.track?.mediaStreamTrack;
      const handle = (st as any)?.getCaptureHandle?.()?.handle;
      if (typeof handle === "string" && handle.startsWith("umeet")) {
        await lp.setScreenShareEnabled(false);
        toast("U-Meet oynasini ulashib bo‘lmaydi — chat va savollar ko‘rinib qoladi. PDF oynasini tanlang.", "screen", "amber");
        return;
      }
      const surface = (st?.getSettings() as any)?.displaySurface;
      if (surface === "monitor") toast("Butun ekran ulashildi — chat ham yozuvga tushishi mumkin. Faqat PDF oynasini ulashing.", "screen", "amber");
      else if (video && st && surface !== "browser")
        toast("Diqqat: oyna ulashilganda kompyuter ovozi uzatilmaydi. Ovozli video uchun Chrome tabini ulashing.", "speakerOff", "amber");
      else if (video && !lp.getTrackPublication(Track.Source.ScreenShareAudio)) toast("Video ovozi ulanmadi: tanlashda «Tab ovozini ham ulashish»ni yoqing.", "speakerOff", "amber");
    });
  };
  const hand = () => {
    const up = !myHand;
    setMyHand(up);
    send("hand", { up });
  };
  const teacherCall = (path: string, body: object = {}) => api(`/api/room/${roomId}/${path}`, { key: linkKey, ...body });
  const muteAll = () => guard("muteall", async () => {
    await teacherCall("mute-all");
    toast("Barcha mikrofonlar o‘chirildi", "micOff", "red");
  });
  const toggleQa = () =>
    guard("qa", async () => {
      if (!qa) {
        if (recorder?.state === "recording") recorder.pause();
        await teacherCall("unmute-all");
        setQa(true);
        toast("Savol-javob boshlandi: o‘quvchilar mikrofoni yoqildi" + (recorder && recorder.state !== "idle" ? ", yozuv pauzada" : ""), "mic", "green");
      } else {
        await teacherCall("mute-all");
        if (recorder?.state === "paused") recorder.resume();
        setQa(false);
        toast("Savol-javob tugadi" + (recorder && recorder.state !== "idle" ? ", yozuv davom etyapti" : ""), "check", "green");
      }
    });
  const setControls = (patch: Partial<Controls>, msg: string) =>
    guard("controls", async () => {
      const r = await teacherCall("controls", patch);
      setCtl(r);
      toast(msg, "shield", "green");
    });
  const kick = (p: Participant) => {
    if (!confirm(`${p.name} darsdan chiqarilsinmi? U shu qurilmadan 3 soat qayta kira olmaydi.`)) return;
    guard("kick", async () => {
      await teacherCall("remove", { identity: p.identity });
      toast(`${p.name} darsdan chiqarildi`, "close", "red");
    });
  };
  const toggleStudio = () =>
    guard("studio", async () => {
      const on = !studio;
      localStorage.setItem("umeet-studio", on ? "1" : "0");
      room.options.audioCaptureDefaults = { ...room.options.audioCaptureDefaults, ...captureAudio(on) };
      const t: any = lp.getTrackPublication(Track.Source.Microphone)?.track;
      if (t?.restartTrack) await t.restartTrack({ ...captureAudio(on), deviceId: room.getActiveDevice("audioinput") });
      setStudio(on);
      toast(on ? "Studiya ovozi yoqildi: shovqin filtri o‘chiq, ovoz tabiiy" : "Oddiy ovoz rejimi", "mic", "green");
    });
  const giveWord = (identity: string, on: boolean) =>
    guard("word", async () => {
      await teacherCall("speaker", { identity, on });
      if (on) setHands((h) => ({ ...h, [identity]: false }));
    });
  const savedMsg = (r: Saved | null | undefined) =>
    r && toast(r.where === "folder" ? `Yozuv saqlandi: «${r.folder}» papkasi` : "Yozuv saqlandi: «Yuklab olinganlar» papkasi", "check", "green");
  const stopRec = async () => savedMsg(await recorder?.stop());
  const recToggle = () =>
    guard("rec", async () => {
      if (!recorder) return;
      if (recorder.state === "idle") {
        // Papkaga yozish ruxsatini shu bosishda so'raymiz (keyin so'rab bo'lmaydi).
        const f = await getFolder();
        if (f && !(await ensurePermission(f, true))) toast("Papkaga ruxsat berilmadi — yozuv «Yuklab olinganlar»ga tushadi", "close", "amber");
        await recorder.start(me.title);
        tick();
        toast("Yozuv boshlandi", "rec", "red");
      } else if (recorder.state === "recording") recorder.pause();
      else if (recorder.state === "paused") recorder.resume();
    });
  const recStop = () => guard("recstop", stopRec);
  const moveToZoom = () =>
    guard("fallback", async () => {
      if (!confirm("Hamma ishtirokchilarga «Zoom’ga o‘ting» oynasi chiqadi. Davom etasizmi?")) return;
      if (recorder && recorder.state !== "idle") await stopRec();
      const r = await teacherCall("fallback");
      setFallback(r.url);
    });
  const share = async () => {
    const url = me.shareUrl;
    try {
      if (navigator.share) await navigator.share({ title: me.title, text: `«${me.title}» jonli darsiga qo‘shiling (U-Meet)`, url });
      else {
        await navigator.clipboard.writeText(url);
        toast("Havola nusxalandi — istalgan odamga yuborishingiz mumkin", "link", "blue");
      }
    } catch {
      /* foydalanuvchi bekor qildi */
    }
  };
  const endLesson = () =>
    guard("end", async () => {
      if (!confirm("Darsni hamma uchun yakunlaysizmi?")) return;
      if (recorder && recorder.state !== "idle") await stopRec();
      await teacherCall("end");
      onLeave("Dars yakunlandi");
    });
  const leave = async () => {
    if (recorder && recorder.state !== "idle") {
      if (!confirm("Yozuv davom etyapti. Chiqsangiz, yozuv to‘xtatilib saqlanadi. Chiqasizmi?")) return;
      await stopRec();
    }
    onLeave();
  };

  /* ---------- Savollar ---------- */
  const ask = (text: string) => {
    const q: Question = { id: `${me.identity}-${Date.now().toString(36)}`, from: me.name, fromId: me.identity, text: text.slice(0, 300), at: Date.now(), voters: [], answered: false };
    upsertQuestion(q);
    send("q", { id: q.id, text: q.text });
  };
  const vote = (id: string) => {
    setQuestions((list) => list.map((q) => (q.id === id && !q.voters.includes(me.identity) ? { ...q, voters: [...q.voters, me.identity] } : q)));
    send("qv", { id });
  };
  const markAnswered = (id: string, answered: boolean) => {
    setQuestions((list) => list.map((q) => (q.id === id ? { ...q, answered } : q)));
    send("qs", { id, answered });
    if (answered && pinned === id) pin(id, false);
  };
  const pin = (id: string, on: boolean) => {
    setPinned(on ? id : null);
    if (on && pinned && pinned !== id) send("qs", { id: pinned, pinned: false });
    send("qs", { id, pinned: on });
  };

  /* ---------- To'liq ekran (telefonda PDF o'qish uchun) ---------- */
  const screenRef = useRef<HTMLDivElement>(null);
  const fullscreen = async () => {
    const el = screenRef.current as any;
    if (!el) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else {
        await (el.requestFullscreen?.() || el.webkitRequestFullscreen?.());
        // Android'da gorizontal holatga o'tkazamiz; iPhone qo'llamasa — jim o'tadi.
        await (window.screen.orientation as any)?.lock?.("landscape").catch(() => undefined);
      }
    } catch {
      /* brauzer ruxsat bermadi */
    }
  };

  /* ---------- Ko'rinish ---------- */
  const gridRef = useRef<HTMLDivElement>(null);
  const [gridSize, setGridSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = gridRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => {
      const w = Math.round(e.contentRect.width), h = Math.round(e.contentRect.height);
      setGridSize((o) => (o.w === w && o.h === h ? o : { w, h }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const people: Participant[] = [lp, ...room.remoteParticipants.values()];
  const teacherP = people.find((p) => roleOf(p) === "teacher");
  const screenPub = teacherP?.getTrackPublication(Track.Source.ScreenShare);
  const screenShown = screenPub?.track && !screenPub.isMuted ? screenPub.track : null;
  const hasCam = (p: Participant) => {
    const pub = p.getTrackPublication(Track.Source.Camera);
    return !!(pub?.track && !pub.isMuted);
  };
  const ordered = [...people].sort((a, b) => {
    const score = (p: Participant) => (roleOf(p) === "teacher" ? 100 : 0) + (p.isSpeaking ? 50 : 0) + (hasCam(p) ? 20 : 0) + (hands[p.identity] ? 10 : 0) + (p === lp ? 5 : 0);
    return score(b) - score(a);
  });
  const maxTiles = screenShown ? (mobile ? 6 : 5) : mobile ? 6 : 12;
  const tiles = ordered.slice(0, maxTiles);
  const hidden = people.length - tiles.length;
  // Zoom kabi: kataklar soniga qarab ustunlar soni va o'lchami hisoblanadi (cho'zilib ketmaydi).
  let gridStyle: CSSProperties | undefined;
  if (!screenShown && gridSize.w > 0 && gridSize.h > 0) {
    const n = tiles.length + (hidden > 0 ? 1 : 0);
    const aspect = mobile && gridSize.h > gridSize.w ? 0.8 : 16 / 9;
    const gap = mobile ? 8 : 10;
    let best = { cols: 1, tw: 0 };
    for (let c = 1; c <= n; c++) {
      const r = Math.ceil(n / c);
      const tw = Math.min((gridSize.w - gap * (c - 1)) / c, ((gridSize.h - gap * (r - 1)) / r) * aspect);
      if (tw > best.tw) best = { cols: c, tw };
    }
    const tw = Math.floor(best.tw);
    gridStyle = { gridTemplateColumns: `repeat(${best.cols}, ${tw}px)`, gridAutoRows: `${Math.floor(tw / aspect)}px`, justifyContent: "center", alignContent: "center" };
  }
  const handCount = Object.values(hands).filter(Boolean).length;
  const openQ = questions.filter((q) => !q.answered).length;
  const state = room.state;
  const canScreen = teacher && !!navigator.mediaDevices?.getDisplayMedia;
  const recUnsupported = teacher ? recorderSupport() : null;
  const pinnedQ = pinned ? questions.find((q) => q.id === pinned) : undefined;
  const micOn = lp.isMicrophoneEnabled;
  const camOn = lp.isCameraEnabled;

  useEffect(() => {
    if (!panel) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPanel("");
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel]);
  const inline = (mobile || phoneLand) && !!screenShown;
  seenRef.current = {
    chat: panel === "chat" || (inline && !panel && inlineTab === "chat"),
    questions: panel === "questions" || (inline && !panel && inlineTab === "questions"),
  };
  useEffect(() => {
    if (seenRef.current.chat) setUnread(0);
    if (seenRef.current.questions) setUnseenQ(0);
  }, [inline, inlineTab, panel]);
  const open = (t: Tab) => {
    if (inline && (t === "chat" || t === "questions")) {
      setPanel("");
      setInlineTab(t);
      return;
    }
    if (panel === t) return setPanel("");
    setPanel(t);
    if (t === "chat") setUnread(0);
    if (t === "questions") setUnseenQ(0);
  };
  const tabs: { id: Tab; label: string; icon: IconName; tone: Tone; badge?: number }[] = [
    { id: "chat", label: "Chat", icon: "chat", tone: "pink", badge: seenRef.current.chat ? 0 : unread },
    { id: "questions", label: "Savollar", icon: "question", tone: "amber", badge: seenRef.current.questions ? 0 : teacher ? openQ : unseenQ },
    { id: "people", label: "Odamlar", icon: "people", tone: "teal", badge: teacher ? handCount : 0 },
    ...(teacher ? [{ id: "teacher" as Tab, label: "Boshqaruv", icon: "sliders" as IconName, tone: "violet" as Tone }] : []),
    { id: "devices", label: "Qurilmalar", icon: "headset", tone: "blue" },
  ];
  const menuBadge = tabs.filter((t) => t.id !== "chat" && !(inline && t.id === "questions")).reduce((s, t) => s + (t.badge || 0), 0);
  const chatEl = (
    <ChatPanel
      chat={chat}
      onSend={(text) => {
        send("chat", { text });
        setChat((c) => [...c, { from: "Siz", text, at: Date.now(), mine: true }]);
      }}
    />
  );
  const questionsEl = (
    <QuestionsPanel
      questions={questions}
      me={me.identity}
      teacher={teacher}
      pinned={pinned}
      onAsk={ask}
      onVote={vote}
      onAnswered={markAnswered}
      onPin={pin}
      onWord={(id) => giveWord(id, true)}
      online={(id) => people.some((p) => p.identity === id)}
    />
  );

  return (
    <div className={"room" + (mobile ? " is-mobile" : "") + (panel ? " panel-open" : "")}>
      <header className="topbar">
        <div className="title">
          <Brand size={30} />
          <span className="divider" />
          <b className="lesson">{me.title}</b>
        </div>
        <div className="top-pills">
          {recorder && recorder.state !== "idle" && (
            <span className={"pill rec " + recorder.state}>
              <i className="rec-dot" />
              {recorder.state === "paused" ? "Pauza" : recorder.state === "saving" ? "Saqlanmoqda…" : "REC"} <span className="hide-sm">{mb(recorder.bytes)}</span>
            </span>
          )}
          {!teacher && (teacherRec === "recording" || teacherRec === "paused") && (
            <span className={"pill rec " + teacherRec} title="O‘qituvchi darsni yozib olmoqda">
              <i className="rec-dot" />
              {teacherRec === "paused" ? "Yozuv pauzada" : <>Dars yozilmoqda</>}
            </span>
          )}
          {ctl.locked && <span className="pill lock hide-sm">🔒 Qulflangan</span>}
          {qa && <span className="pill live">Savol-javob</span>}
          <span className="pill"><Timer start={startedAt} /></span>
          <button className="pill pill-btn" onClick={() => open("people")} aria-label="Ishtirokchilar">
            <Icon name="people" tone="teal" size={16} flat /> {people.length}
          </button>
          <Signal q={lp.connectionQuality} />
        </div>
      </header>

      {pinnedQ && (
        <div className="pinned">
          <Icon name="question" tone="amber" size={26} />
          <div className="pinned-text">
            <small>{pinnedQ.from} so‘radi</small>
            <span>{pinnedQ.text}</span>
          </div>
          {teacher && (
            <button className="icon-btn" onClick={() => pin(pinnedQ.id, false)} aria-label="Ekrandan olish"><Icon name="close" tone="slate" size={16} flat /></button>
          )}
        </div>
      )}
      {inline && screenShown ? (
        <main className={"stage inline" + (phoneLand ? " land" : "")}>
          <div className="screen" ref={screenRef}>
            <ZoomBox resetKey={screenShown.sid || ""}>
              <VideoView track={screenShown} fit="contain" />
            </ZoomBox>
            <button className="fs-btn" onClick={fullscreen} aria-label="To‘liq ekran"><Icon name="expand" tone="slate" size={16} flat /></button>
          </div>
          {!phoneLand && (
            <div className="mini-strip">
              {ordered.slice(0, 12).map((p) => (
                <MiniPerson key={p.identity} p={p} me={p === lp} hand={!!hands[p.identity]} teacher={roleOf(p) === "teacher"} />
              ))}
              {people.length > 12 && <button className="mini more" onClick={() => open("people")}>+{people.length - 12}</button>}
            </div>
          )}
          <section className="inline-chat">
            <div className="inline-tabs">
              <button className={"tab" + (inlineTab === "chat" ? " on" : "")} onClick={() => setInlineTab("chat")}>
                <Icon name="chat" tone="pink" size={16} flat /> Chat
                {!seenRef.current.chat && unread ? <i className="badge">{unread}</i> : null}
              </button>
              <button className={"tab" + (inlineTab === "questions" ? " on" : "")} onClick={() => setInlineTab("questions")}>
                <Icon name="question" tone="amber" size={16} flat /> Savollar
                {!seenRef.current.questions && (teacher ? openQ : unseenQ) ? <i className="badge">{teacher ? openQ : unseenQ}</i> : null}
              </button>
            </div>
            {inlineTab === "chat" ? chatEl : questionsEl}
          </section>
        </main>
      ) : (
      <main className={"stage" + (screenShown ? " with-screen" : "")}>
        {screenShown && (
          <div className="screen" ref={screenRef} onDoubleClick={fullscreen}>
            <VideoView track={screenShown} fit="contain" />
            <span className="tag">{teacherP?.name} ekrani</span>
            <button className="fs-btn" onClick={fullscreen} aria-label="To‘liq ekran"><Icon name="expand" tone="slate" size={16} flat /> <span>To‘liq ekran</span></button>
          </div>
        )}
        <div className={screenShown ? "strip" : "grid n" + Math.min(tiles.length, 12)} ref={gridRef} style={gridStyle}>
          {tiles.map((p) => (
            <Tile key={p.identity} p={p} me={p === lp} hand={!!hands[p.identity]} teacher={roleOf(p) === "teacher"} />
          ))}
          {hidden > 0 && (
            <button className="tile more" onClick={() => open("people")}>+{hidden}</button>
          )}
        </div>
      </main>
      )}

      {(state === ConnectionState.Reconnecting || state === ConnectionState.SignalReconnecting || lp.connectionQuality === ConnectionQuality.Lost) && (
        <div className="overlay"><span className="spinner" /> Internet uzildi. Qayta ulanmoqda…</div>
      )}
      {!room.canPlaybackAudio && (
        <button className="overlay overlay-btn" onClick={() => room.startAudio()}><Icon name="speaker" tone="blue" size={26} /> Ovozni yoqish uchun bosing</button>
      )}

      {fallback && (
        <div className="modal-back">
          <div className="modal">
            <div className="hero-icon"><Icon name="swap" tone="blue" size={52} /></div>
            <h2>Dars Zoom’ga ko‘chirildi</h2>
            <p className="muted">{teacher ? "O‘quvchilarga xabar yuborildi. Zoom darsini oching." : "O‘qituvchi darsni Zoom’da davom ettiradi. Quyidagi tugmani bosing."}</p>
            <a className="btn primary big wide btn3d" href={fallback} target="_blank" rel="noopener" onClick={() => setTimeout(() => onLeave("Dars Zoom’ga ko‘chirildi"), 800)}>
              Zoom’ga o‘tish
            </a>
            <button className="btn ghost wide" onClick={() => setFallback(null)}>Shu yerda qolish</button>
          </div>
        </div>
      )}

      {sharePick && (
        <div className="modal-back" onClick={() => setSharePick(false)}>
          <div className="modal share-pick" onClick={(e) => e.stopPropagation()}>
            <h2>Nimani ko‘rsatasiz?</h2>
            <button className="pick" onClick={() => startShare("doc")}>
              <Icon name="screen" tone="cyan" size={40} />
              <span><b>PDF, hujjat, slayd</b><small>Matn juda tiniq (15 kadr/s). Tanlash oynasida PDF dasturi oynasini belgilang.</small></span>
            </button>
            <button className="pick" onClick={() => startShare("video")}>
              <Icon name="play" tone="pink" size={40} />
              <span><b>Video yoki multfilm</b><small>Silliq harakat (30 kadr/s). Ovoz ham kerak bo‘lsa: «Chrome tab» bo‘limidan videoni tanlang va «Tab ovozini ham ulashish»ni yoqing.</small></span>
            </button>
            <p className="muted small">Chat, savollar va U-Meet oynasi hech qachon o‘quvchilarga ham, yozuvga ham ulashilmaydi.</p>
            <button className="btn ghost wide" onClick={() => setSharePick(false)}>Bekor qilish</button>
          </div>
        </div>
      )}

      <div className="toasts">
        {toasts.map((t) => (
          <div className="toast" key={t.id}>
            {t.icon && <Icon name={t.icon} tone={t.tone || "slate"} size={22} />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>

      {panel && (
        <>
          {mobile && <div className="sheet-back" onClick={() => setPanel("")} />}
          <PanelGuard onClose={() => setPanel("")}>
            <aside className={"panel" + (mobile ? " sheet" : "")}>
              {mobile && <div className="grabber" />}
              <div className="panel-head">
                {panel === "menu" ? (
                  <b className="panel-title">Menyu</b>
                ) : (
                  <nav className="tabs">
                    {tabs.map((t) => (
                      <button key={t.id} className={"tab" + (panel === t.id ? " on" : "")} onClick={() => open(t.id)}>
                        <Icon name={t.icon} tone={t.tone} size={18} flat />
                        <span>{t.label}</span>
                        {t.badge ? <i className="badge">{t.badge}</i> : null}
                      </button>
                    ))}
                  </nav>
                )}
                <button className="icon-btn" onClick={() => setPanel("")} aria-label="Yopish"><Icon name="close" tone="slate" size={16} flat /></button>
              </div>

              {panel === "menu" && (
                <div className="menu-grid">
                  {tabs.filter((t) => t.id !== "chat").map((t) => (
                    <button key={t.id} className="menu-tile" onClick={() => open(t.id)}>
                      <span className="menu-ico"><Icon name={t.icon} tone={t.tone} size={34} />{t.badge ? <i className="badge">{t.badge}</i> : null}</span>
                      <span>{t.label}</span>
                    </button>
                  ))}
                  <button className="menu-tile" onClick={share}>
                    <span className="menu-ico"><Icon name="link" tone="cyan" size={34} /></span>
                    <span>Taklif qilish</span>
                  </button>
                  {screenShown && (
                    <button className="menu-tile" onClick={() => { setPanel(""); fullscreen(); }}>
                      <span className="menu-ico"><Icon name="expand" tone="slate" size={34} /></span>
                      <span>To‘liq ekran</span>
                    </button>
                  )}
                </div>
              )}

              {panel === "chat" && chatEl}

              {panel === "questions" && questionsEl}

              {panel === "people" && (
                <div className="scroll people">
                  <button className="btn wide small" onClick={share}><Icon name="link" tone="cyan" size={18} flat /> Darsga taklif qilish</button>
                  {[...people].sort((a, b) => Number(!!hands[b.identity]) - Number(!!hands[a.identity])).map((p) => (
                    <div className={"person" + (p.isSpeaking ? " speaking" : "")} key={p.identity}>
                      <Avatar name={p.name || "?"} size={36} />
                      <span className="person-name">
                        <b>{p.name}{p === lp ? " (siz)" : ""}</b>
                        <small>{roleOf(p) === "teacher" ? "O‘qituvchi" : hands[p.identity] ? "Qo‘l ko‘tardi" : "O‘quvchi"}</small>
                      </span>
                      {hands[p.identity] && <Icon name="hand" tone="amber" size={22} />}
                      <Icon name={p.isMicrophoneEnabled ? "mic" : "micOff"} tone={p.isMicrophoneEnabled ? "green" : "red"} size={20} flat />
                      {teacher && p !== lp && roleOf(p) !== "teacher" && (
                        <>
                          {p.isMicrophoneEnabled
                            ? <button className="btn small" onClick={() => giveWord(p.identity, false)}>O‘chirish</button>
                            : <button className="btn small primary" onClick={() => giveWord(p.identity, true)}>So‘z berish</button>}
                          <button className="icon-btn danger" onClick={() => kick(p)} aria-label={`${p.name}ni chiqarish`} title="Darsdan chiqarish"><Icon name="leave" tone="red" size={18} flat /></button>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {panel === "devices" && <Devices room={room} />}

              {panel === "teacher" && teacher && (
                <div className="scroll tpanel">
                  <div className="action-grid">
                    <Action
                      icon="people"
                      tone="teal"
                      label={ctl.micLock && ctl.camLock ? "Konferensiya rejimi yoniq" : "Konferensiya rejimi"}
                      hint="Ko‘p tinglovchi uchun: mikrofon va kameralar qulf, so‘zni qo‘l ko‘targanlarga berasiz"
                      active={ctl.micLock && ctl.camLock}
                      onClick={() =>
                        ctl.micLock && ctl.camLock
                          ? setControls({ micLock: false, camLock: false }, "Konferensiya rejimi o‘chdi")
                          : setControls({ micLock: true, camLock: true }, "Konferensiya rejimi: tinglovchilar faqat ko‘radi va eshitadi")
                      }
                      disabled={!!busy}
                    />
                    <Action icon="link" tone="cyan" label="Havolani ulashish" onClick={share} />
                    <Action icon="speakerOff" tone="red" label="Hammani ovozsiz qilish" onClick={muteAll} disabled={!!busy} />
                    <Action
                      icon={ctl.micLock ? "micOff" : "mic"}
                      tone={ctl.micLock ? "red" : "green"}
                      label={ctl.micLock ? "Mikrofonlar qulflangan" : "Mikrofonlarni qulflash"}
                      hint={ctl.micLock ? "Faqat siz so‘z berganlar gapiradi" : "O‘quvchi o‘zi yoqa olmaydi"}
                      active={ctl.micLock}
                      onClick={() => setControls({ micLock: !ctl.micLock }, ctl.micLock ? "Mikrofon qulfi ochildi" : "Mikrofonlar qulflandi — faqat so‘z berilganlar gapiradi")}
                      disabled={!!busy}
                    />
                    <Action
                      icon={ctl.camLock ? "camOff" : "cam"}
                      tone={ctl.camLock ? "red" : "violet"}
                      label={ctl.camLock ? "Kameralar qulflangan" : "Kameralarni qulflash"}
                      active={ctl.camLock}
                      onClick={() => setControls({ camLock: !ctl.camLock }, ctl.camLock ? "Kamera qulfi ochildi" : "O‘quvchilar kamerasi qulflandi")}
                      disabled={!!busy}
                    />
                    <Action
                      icon="shield"
                      tone={ctl.locked ? "amber" : "teal"}
                      label={ctl.locked ? "Dars qulflangan" : "Darsni qulflash"}
                      hint={ctl.locked ? "Yangi odam kira olmaydi" : "Begonalar kirmasin"}
                      active={ctl.locked}
                      onClick={() => setControls({ locked: !ctl.locked }, ctl.locked ? "Dars ochildi — yangi ishtirokchilar kira oladi" : "Dars qulflandi — yangi ishtirokchi kira olmaydi")}
                      disabled={!!busy}
                    />
                    <Action icon="headset" tone="blue" label={studio ? "Studiya ovozi yoniq" : "Studiya ovozi"} hint="Yaxshi mikrofon/quloqchin bilan: filtrsiz tabiiy ovoz" active={studio} onClick={toggleStudio} disabled={!!busy} />
                    <Action icon={qa ? "check" : "mic"} tone={qa ? "green" : "amber"} label={qa ? "Savol-javobni tugatish" : "Savol-javob rejimi"} hint={qa ? "Yozuv davom etadi" : "Hammaga mikrofon, yozuv pauza"} onClick={toggleQa} active={qa} disabled={!!busy} />
                    {!recUnsupported && (
                      <Action
                        icon={recorder?.state === "idle" ? "rec" : recorder?.state === "recording" ? "pause" : "play"}
                        tone="red"
                        label={recorder?.state === "idle" ? "Yozuvni boshlash" : recorder?.state === "recording" ? "Yozuvni pauza" : "Yozuvni davom ettirish"}
                        onClick={recToggle}
                        active={recorder?.state === "recording"}
                        disabled={!!busy || recorder?.state === "saving"}
                      />
                    )}
                    {recorder && recorder.state !== "idle" && <Action icon="stop" tone="slate" label="To‘xtatib saqlash" onClick={recStop} disabled={!!busy} />}
                    {me.fallbackUrl && <Action icon="swap" tone="blue" label="Hammani Zoom’ga o‘tkazish" hint="Sifat yomon bo‘lsa" onClick={moveToZoom} disabled={!!busy} />}
                  </div>
                  {recUnsupported ? (
                    <p className="error small">{recUnsupported}</p>
                  ) : (
                    <>
                      <RecFolder />
                      <div className="info-box">
                        <Icon name="shield" tone="green" size={24} />
                        <p className="small">
                          Yozuvga <b>faqat ulashilgan oyna</b> (PDF) — bo‘lmasa kamerangiz — va ovozlar tushadi. <b>Chat, savollar va U-Meet oynasi yozilmaydi.</b> Savol-javob rejimida yozuv o‘zi pauza qiladi. Format: MP4, brauzer yopilib qolsa ham yozilgan qism yo‘qolmaydi.
                        </p>
                      </div>
                    </>
                  )}
                  <InstallButton />
                  {!me.fallbackUrl && <p className="muted small">Zaxira Zoom havolasi kiritilmagan. Admin sahifasida qo‘shsangiz, «Zoom’ga o‘tkazish» tugmasi paydo bo‘ladi.</p>}
                  <button className="btn wide danger" disabled={!!busy} onClick={endLesson}><Icon name="power" tone="red" size={18} flat /> Darsni hamma uchun yakunlash</button>
                </div>
              )}
            </aside>
          </PanelGuard>
        </>
      )}

      <footer className="dock-wrap">
        <div className="dock">
          <Ctl icon={micOn ? "mic" : "micOff"} tone={micOn ? "green" : "red"} label={micOn ? "Mikrofon" : micLocked ? "Qulflangan" : "Ovozsiz"} state={micOn ? (lp.isSpeaking ? "talk" : "on") : micLocked ? "lock" : "off"} onClick={mic} />
          <Ctl icon={camOn ? "cam" : "camOff"} tone={camOn ? "violet" : "slate"} label={!camOn && camLocked ? "Qulflangan" : "Kamera"} state={camOn ? "on" : camLocked ? "lock" : undefined} onClick={cam} />
          {canScreen && <Ctl icon="screen" tone="cyan" label={lp.isScreenShareEnabled ? "To‘xtatish" : "Ekran"} state={lp.isScreenShareEnabled ? "on" : undefined} onClick={screen} />}
          {!teacher && <Ctl icon="hand" tone="amber" label={myHand ? "Tushirish" : "Qo‘l"} state={myHand ? "on" : undefined} onClick={hand} />}
          <span className="dock-sep" />
          <Ctl icon="chat" tone="pink" label="Chat" badge={panel === "chat" ? 0 : unread} state={panel === "chat" ? "on" : undefined} onClick={() => open("chat")} />
          {mobile ? (
            <Ctl icon="more" tone="slate" label="Menyu" badge={menuBadge} state={panel && panel !== "chat" ? "on" : undefined} onClick={() => setPanel(panel && panel !== "chat" ? "" : "menu")} />
          ) : (
            tabs.filter((t) => t.id !== "chat").map((t) => (
              <Ctl key={t.id} icon={t.icon} tone={t.tone} label={t.label} badge={t.badge} state={panel === t.id ? "on" : undefined} onClick={() => open(t.id)} />
            ))
          )}
          <span className="dock-sep" />
          <Ctl icon="leave" tone="red" label="Chiqish" state="leave" onClick={leave} />
        </div>
      </footer>
    </div>
  );
}

/** Yozuvlar saqlanadigan papka (kompyuterda). */
function RecFolder() {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    getFolder().then((h) => setName(h?.name || null));
  }, []);
  if (!folderSupported()) return null;
  return (
    <div className="folder-row">
      <Icon name="folder" tone="amber" size={26} />
      <span className="folder-name">
        <small>Yozuvlar saqlanadigan joy</small>
        <b>{name || "Yuklab olinganlar (Downloads)"}</b>
      </span>
      <button className="btn small" onClick={async () => { const h = await pickFolder(); if (h) setName(h.name); }}>{name ? "O‘zgartirish" : "Papka tanlash"}</button>
    </div>
  );
}

/** Ekran ostidagi ixcham ishtirokchi: kamera bo'lsa kichik video, bo'lmasa avatar. */
function MiniPerson({ p, me, hand, teacher }: { p: Participant; me: boolean; hand: boolean; teacher: boolean }) {
  const pub = p.getTrackPublication(Track.Source.Camera);
  const track = pub?.track && !pub.isMuted ? pub.track : null;
  return (
    <div className={"mini" + (p.isSpeaking ? " speaking" : "") + (teacher ? " is-teacher" : "")} title={p.name + (me ? " (siz)" : "")}>
      {track ? <VideoView track={track} fit="cover" mirror={me} /> : <Avatar name={p.name || "?"} size={40} />}
      {hand && <span className="mini-hand">✋</span>}
      {!p.isMicrophoneEnabled ? null : <span className="mini-mic" />}
    </div>
  );
}

/** Barmoq bilan kattalashtirish (2 barmoq), surish (1 barmoq) va ikki marta bosib 2,5× yaqinlashtirish.
 *  Faqat transform — GPU'da, qotirmaydi. */
function ZoomBox({ children, resetKey }: { children: ReactNode; resetKey: string }) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const st = useRef({ s: 1, x: 0, y: 0 });
  const pts = useRef(new Map<number, { x: number; y: number }>());
  const start = useRef<any>(null);
  const tap = useRef({ t: 0, x: 0, y: 0, moved: false });
  const apply = (anim = false) => {
    const el = inner.current;
    const b = box.current;
    if (!el || !b) return;
    const { s } = st.current;
    const mx = ((s - 1) * b.clientWidth) / 2;
    const my = ((s - 1) * b.clientHeight) / 2;
    st.current.x = Math.max(-mx, Math.min(mx, st.current.x));
    st.current.y = Math.max(-my, Math.min(my, st.current.y));
    el.style.transition = anim ? "transform .18s ease-out" : "none";
    el.style.transform = `translate(${st.current.x}px, ${st.current.y}px) scale(${s})`;
  };
  useEffect(() => {
    st.current = { s: 1, x: 0, y: 0 };
    apply();
  }, [resetKey]);
  const dist = () => {
    const [a, b] = [...pts.current.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  return (
    <div
      ref={box}
      className="zoom-box"
      onPointerDown={(e) => {
        (e.target as Element).setPointerCapture?.(e.pointerId);
        pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pts.current.size === 2) start.current = { d: dist(), s: st.current.s };
        else start.current = { px: e.clientX, py: e.clientY, x: st.current.x, y: st.current.y };
        tap.current.moved = false;
      }}
      onPointerMove={(e) => {
        if (!pts.current.has(e.pointerId)) return;
        pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const sp = start.current;
        if (!sp) return;
        if (pts.current.size === 2 && sp.d) {
          st.current.s = Math.max(1, Math.min(4, (sp.s * dist()) / sp.d));
          tap.current.moved = true;
          apply();
        } else if (pts.current.size === 1 && sp.px != null) {
          const dx = e.clientX - sp.px, dy = e.clientY - sp.py;
          if (Math.abs(dx) + Math.abs(dy) > 8) tap.current.moved = true;
          if (st.current.s > 1) {
            st.current.x = sp.x + dx;
            st.current.y = sp.y + dy;
            apply();
          }
        }
      }}
      onPointerUp={(e) => {
        pts.current.delete(e.pointerId);
        if (pts.current.size === 1) {
          const [p] = [...pts.current.values()];
          start.current = { px: p.x, py: p.y, x: st.current.x, y: st.current.y };
          return;
        }
        if (pts.current.size) return;
        const now = Date.now();
        if (!tap.current.moved && now - tap.current.t < 320 && Math.hypot(e.clientX - tap.current.x, e.clientY - tap.current.y) < 30) {
          const b = box.current!.getBoundingClientRect();
          if (st.current.s > 1) st.current = { s: 1, x: 0, y: 0 };
          else {
            const s = 2.5;
            // bosilgan joyni markazga olib kelamiz
            st.current = { s, x: -(e.clientX - b.left - b.width / 2) * (s - 1), y: -(e.clientY - b.top - b.height / 2) * (s - 1) };
          }
          apply(true);
          tap.current.t = 0;
        } else tap.current = { t: now, x: e.clientX, y: e.clientY, moved: false };
      }}
      onPointerCancel={(e) => pts.current.delete(e.pointerId)}
    >
      <div ref={inner} className="zoom-inner">{children}</div>
    </div>
  );
}

/** Soniya hisoblagich — alohida komponent: butun xona har soniyada qayta chizilmaydi. */
function Timer({ start }: { start: number }) {
  const [, t] = useReducer((x) => x + 1, 0);
  useEffect(() => {
    const id = setInterval(t, 1000);
    return () => clearInterval(id);
  }, []);
  const s = Math.floor((Date.now() - start) / 1000);
  return <>{`${Math.floor(s / 3600) ? Math.floor(s / 3600) + ":" : ""}${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`}</>;
}

function Ctl({ label, icon, tone, onClick, state, badge }: { label: string; icon: IconName; tone: Tone; onClick: () => void; state?: "on" | "off" | "talk" | "leave" | "lock"; badge?: number }) {
  return (
    <button className={"ctl" + (state ? " " + state : "")} onClick={onClick} aria-label={label} aria-pressed={state === "on" || state === "talk"}>
      <span className="ctl-face">
        <Icon name={icon} tone={tone} size={26} />
        {badge ? <i className="badge">{badge > 99 ? "99+" : badge}</i> : null}
        {state === "lock" && <i className="lock-badge">🔒</i>}
      </span>
      <span className="lbl">{label}</span>
    </button>
  );
}

function Action({ icon, tone, label, hint, onClick, active, disabled }: { icon: IconName; tone: Tone; label: string; hint?: string; onClick: () => void; active?: boolean; disabled?: boolean }) {
  return (
    <button className={"action" + (active ? " on" : "")} onClick={onClick} disabled={disabled}>
      <Icon name={icon} tone={tone} size={32} />
      <b>{label}</b>
      {hint && <small>{hint}</small>}
    </button>
  );
}

function Signal({ q }: { q: ConnectionQuality }) {
  const cls = q === ConnectionQuality.Excellent ? 3 : q === ConnectionQuality.Good ? 2 : q === ConnectionQuality.Poor ? 1 : q === ConnectionQuality.Lost ? 0 : -1;
  const text = cls >= 2 ? "Internet yaxshi" : cls === 1 ? "Internet sust" : cls === 0 ? "Internet uzildi" : "Tekshirilmoqda";
  return (
    <span className={"signal s" + cls} title={text} aria-label={text}>
      <i /><i /><i />
    </span>
  );
}

const Avatar = memo(function Avatar({ name, size }: { name: string; size?: number }) {
  const h = hueOf(name);
  return (
    <span
      className="avatar3d"
      style={{ ...(size ? { width: size, height: size, fontSize: size * 0.38 } : {}), background: `radial-gradient(circle at 32% 28%, hsl(${h} 95% 80%), hsl(${h} 75% 55%) 45%, hsl(${h} 70% 30%) 100%)` }}
    >
      {initialsOf(name)}
    </span>
  );
});

function Tile({ p, me, hand, teacher }: { p: Participant; me: boolean; hand: boolean; teacher: boolean }) {
  const pub = p.getTrackPublication(Track.Source.Camera);
  const track = pub?.track && !pub.isMuted ? pub.track : null;
  return (
    <div className={"tile" + (p.isSpeaking ? " speaking" : "")}>
      {track ? <VideoView track={track} fit="cover" mirror={me && p instanceof LocalParticipant} /> : <div className="tile-empty"><Avatar name={p.name || "?"} /></div>}
      {hand && <span className="tile-hand"><Icon name="hand" tone="amber" size={26} /></span>}
      <span className="tag">
        {!p.isMicrophoneEnabled && <Icon name="micOff" tone="red" size={14} flat />}
        {teacher && <i className="teacher-chip">Ustoz</i>}
        <span className="tag-name">{p.name}{me ? " (siz)" : ""}</span>
      </span>
    </div>
  );
}

function VideoView({ track, fit, mirror }: { track: Track; fit: "cover" | "contain"; mirror?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);
  return <video ref={ref} autoPlay playsInline muted style={{ objectFit: fit, transform: mirror ? "scaleX(-1)" : undefined }} />;
}

function Composer({ placeholder, onSend, max = 1000, tone = "blue" }: { placeholder: string; onSend: (t: string) => void; max?: number; tone?: Tone }) {
  const [text, setText] = useState("");
  const go = () => {
    const t = text.trim();
    if (!t) return;
    onSend(t.slice(0, max));
    setText("");
  };
  return (
    <div className="composer">
      <input className="input" value={text} maxLength={max} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && go()} placeholder={placeholder} enterKeyHint="send" />
      <button className="send-btn" onClick={go} aria-label="Yuborish" disabled={!text.trim()}>
        <Icon name="send" tone={tone} size={24} />
      </button>
    </div>
  );
}

function ChatPanel({ chat, onSend }: { chat: Chat[]; onSend: (t: string) => void }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Diqqat: qavslar shart — yangi Chrome'da scrollIntoView Promise qaytaradi, React uni "tozalash funksiyasi" deb chaqirib yiqilardi.
    end.current?.scrollIntoView({ block: "end" });
  }, [chat.length]);
  return (
    <div className="chat">
      <div className="msgs">
        {chat.length === 0 && (
          <div className="empty">
            <Icon name="chat" tone="pink" size={48} />
            <p className="muted small">Xabarlar shu yerda ko‘rinadi.</p>
          </div>
        )}
        {chat.map((m, i) => {
          const same = i > 0 && chat[i - 1].from === m.from && m.at - chat[i - 1].at < 120_000;
          return (
            <div className={"msg" + (m.mine ? " mine" : "") + (same ? " cont" : "")} key={i}>
              {!m.mine && !same && <Avatar name={m.from} size={28} />}
              <div className={"bubble" + (m.teacher && !m.mine ? " from-teacher" : "")}>
                {!m.mine && !same && <b>{m.from}{m.teacher && <i className="teacher-chip">Ustoz</i>}</b>}
                <span>{m.text}</span>
              </div>
            </div>
          );
        })}
        <div ref={end} />
      </div>
      <Composer placeholder="Xabar yozing…" onSend={onSend} tone="pink" />
    </div>
  );
}

function QuestionsPanel(props: {
  questions: Question[];
  me: string;
  teacher: boolean;
  pinned: string | null;
  onAsk: (t: string) => void;
  onVote: (id: string) => void;
  onAnswered: (id: string, v: boolean) => void;
  onPin: (id: string, v: boolean) => void;
  onWord: (identity: string) => void;
  online: (identity: string) => boolean;
}) {
  const { questions, me, teacher, pinned } = props;
  const sorted = [...questions].sort((a, b) => Number(a.answered) - Number(b.answered) || b.voters.length - a.voters.length || a.at - b.at);
  return (
    <div className="chat">
      <div className="msgs">
        {sorted.length === 0 && (
          <div className="empty">
            <Icon name="question" tone="amber" size={48} />
            <p className="muted small">{teacher ? "O‘quvchilar savollari shu yerda chiqadi. Eng ko‘p ovoz olgani tepada turadi." : "Savolingizni yozing — o‘qituvchi ko‘radi. Boshqalarning savoliga ovoz berishingiz mumkin."}</p>
          </div>
        )}
        {sorted.map((q) => {
          const voted = q.voters.includes(me) || q.fromId === me;
          return (
            <div className={"qcard" + (q.answered ? " answered" : "") + (pinned === q.id ? " pinned-card" : "")} key={q.id}>
              <button className={"vote" + (voted ? " done" : "")} onClick={() => !voted && props.onVote(q.id)} disabled={voted} aria-label="Ovoz berish">
                <Icon name="up" tone={voted ? "amber" : "slate"} size={18} flat />
                <b>{q.voters.length}</b>
              </button>
              <div className="qbody">
                <small>{q.fromId === me ? "Siz" : q.from}{q.answered ? " · javob berildi" : ""}</small>
                <span>{q.text}</span>
                {teacher && (
                  <div className="qactions">
                    {!q.answered && (
                      <button className="chip" onClick={() => props.onPin(q.id, pinned !== q.id)}>
                        <Icon name="pin" tone="violet" size={14} flat /> {pinned === q.id ? "Ekrandan olish" : "Ekranga"}
                      </button>
                    )}
                    {!q.answered && q.fromId !== me && props.online(q.fromId) && (
                      <button className="chip" onClick={() => props.onWord(q.fromId)}>
                        <Icon name="mic" tone="green" size={14} flat /> So‘z berish
                      </button>
                    )}
                    <button className="chip" onClick={() => props.onAnswered(q.id, !q.answered)}>
                      <Icon name="check" tone="green" size={14} flat /> {q.answered ? "Qaytarish" : "Javob berildi"}
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <Composer placeholder={teacher ? "Savol qo‘shish…" : "Savolingizni yozing…"} onSend={props.onAsk} max={300} tone="amber" />
    </div>
  );
}

/** Mikrofon, karnay va kamerani tanlash. Ruxsat so'ramaydi — faqat mavjudlarini ko'rsatadi. */
function Devices({ room }: { room: Room }) {
  const [list, setList] = useState<Record<string, MediaDeviceInfo[]>>({});
  const [, tick] = useReducer((x) => x + 1, 0);
  useEffect(() => {
    (async () => {
      const out: Record<string, MediaDeviceInfo[]> = {};
      for (const k of ["audioinput", "audiooutput", "videoinput"] as MediaDeviceKind[]) out[k] = await Room.getLocalDevices(k, false).catch(() => []);
      setList(out);
    })();
  }, []);
  const rows: { kind: MediaDeviceKind; label: string; icon: IconName; tone: Tone }[] = [
    { kind: "audioinput", label: "Mikrofon", icon: "mic", tone: "green" },
    { kind: "audiooutput", label: "Karnay / quloqchin", icon: "speaker", tone: "blue" },
    { kind: "videoinput", label: "Kamera", icon: "cam", tone: "violet" },
  ];
  return (
    <div className="scroll devices">
      {rows.map((r) => {
        const items = (list[r.kind] || []).filter((d) => d.deviceId);
        if (!items.length) return null;
        return (
          <label className="device" key={r.kind}>
            <span className="device-head"><Icon name={r.icon} tone={r.tone} size={26} /> {r.label}</span>
            <select
              className="input"
              value={room.getActiveDevice(r.kind) || items[0].deviceId}
              onChange={(e) => room.switchActiveDevice(r.kind, e.target.value).then(tick).catch(() => undefined)}
            >
              {items.map((d, i) => (
                <option key={d.deviceId} value={d.deviceId}>{d.label || `${r.label} ${i + 1}`}</option>
              ))}
            </select>
          </label>
        );
      })}
      <button className="btn wide" onClick={() => room.startAudio()}><Icon name="speaker" tone="blue" size={20} flat /> Ovoz eshitilmayaptimi? Bosing</button>
      <p className="muted small">Ro‘yxat bo‘sh bo‘lsa, avval mikrofon yoki kamerani bir marta yoqing — brauzer qurilmalarni shundan keyin ko‘rsatadi.</p>
    </div>
  );
}

const CHIPS = ["Ovoz uzilib qoldi", "Ovoz kechikdi", "Ekran xira edi", "Video qotib qoldi", "Kirish qiyin bo‘ldi", "Hammasi yaxshi"];
function Rating({ note, onSend }: { note: string; onSend: (score: number, comment: string) => Promise<void> }) {
  const [score, setScore] = useState(0);
  const [chips, setChips] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const labels = ["", "Juda yomon", "Yomon", "O‘rtacha", "Yaxshi", "A’lo"];
  return (
    <div className="page center">
      <div className="card narrow hero-card">
        <Brand size={36} />
        {note && <p className="pill note">{note}</p>}
        <h1>Dars sifati qanday bo‘ldi?</h1>
        <p className="muted">Ovoz, ekran va ulanishni Zoom bilan solishtirib baholang.</p>
        <div className="stars">
          {[1, 2, 3, 4, 5].map((n) => (
            <button key={n} className={"star" + (n <= score ? " on" : "")} onClick={() => setScore(n)} aria-label={labels[n]}>
              <Icon name="star" tone={n <= score ? "amber" : "slate"} size={44} flat={n > score} />
            </button>
          ))}
        </div>
        <p className="center-text">{labels[score] || " "}</p>
        <div className="chips">
          {CHIPS.map((c) => (
            <button key={c} className={"chip" + (chips.includes(c) ? " on" : "")} onClick={() => setChips((x) => (x.includes(c) ? x.filter((y) => y !== c) : [...x, c]))}>{c}</button>
          ))}
        </div>
        <textarea className="input" rows={3} placeholder="Izoh (ixtiyoriy)" value={text} onChange={(e) => setText(e.target.value)} />
        <button
          className="btn primary wide big btn3d"
          disabled={!score || sending}
          onClick={async () => {
            setSending(true);
            await onSend(score, [chips.join(", "), text.trim()].filter(Boolean).join(". "));
          }}
        >
          {sending ? "Yuborilmoqda…" : "Yuborish"}
        </button>
        <button className="btn ghost wide" onClick={() => location.reload()}>Darsga qayta kirish</button>
      </div>
    </div>
  );
}

/** Panel (chat, ishtirokchilar, boshqaruv) ichidagi xato darsni yopib yubormasin. */
class PanelGuard extends Component<{ children: ReactNode; onClose: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    reportError(error, "panel");
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <aside className="panel">
        <p className="error">Bu bo‘limda xatolik yuz berdi. Dars davom etyapti.</p>
        <button className="btn wide" onClick={() => { this.setState({ failed: false }); this.props.onClose(); }}>Yopish</button>
      </aside>
    );
  }
}
