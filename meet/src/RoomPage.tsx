import { Component, type ReactNode, useEffect, useMemo, useReducer, useRef, useState } from "react";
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
import { LessonRecorder, deleteSaved, downloadSaved, listSaved, mb, recorderSupport } from "./recorder";

type Joined = { url: string; token: string; role: "teacher" | "student"; title: string; identity: string; name: string; fallbackUrl: string | null; shareUrl: string };
type Phase = "prejoin" | "joining" | "in" | "rate" | "done";

const roleOf = (p: Participant) => {
  try {
    return JSON.parse(p.metadata || "{}").role === "teacher" ? "teacher" : "student";
  } catch {
    return "student";
  }
};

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
      const j = await api<Joined>("/api/join", { room: roomId, key: linkKey, name: name.trim() });
      const teacher = j.role === "teacher";
      const r = new Room({
        adaptiveStream: true,
        dynacast: true,
        disconnectOnPageLeave: true,
        audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        videoCaptureDefaults: { resolution: (teacher ? VideoPresets.h720 : VideoPresets.h360).resolution },
        publishDefaults: {
          videoEncoding: (teacher ? VideoPresets.h720 : VideoPresets.h360).encoding,
          videoSimulcastLayers: teacher ? [VideoPresets.h180, VideoPresets.h360] : [VideoPresets.h180],
          // PDF va slaydlar uchun: yuqori aniqlik, kam kadr — matn tiniq chiqadi.
          screenShareEncoding: { maxBitrate: 2_500_000, maxFramerate: 15 },
          // Ikkinchi qatlam ham 15 kadr/s: aks holda ekrani kichik o'quvchilar 5 kadr/s (qotgandek) ko'rardi.
          screenShareSimulcastLayers: [ScreenSharePresets.h720fps15],
          audioPreset: AudioPresets.speech,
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
      setErr(e?.fromServer ? e.message : "Ulanib bo‘lmadi. Internetni tekshirib, qayta urinib ko‘ring");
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

  if (phase === "in" && room && joined) return <Classroom room={room} me={joined} roomId={roomId} linkKey={linkKey} onLeave={leave} />;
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
        <div className="card narrow">
          <h1>Rahmat!</h1>
          <p className="muted">Bahoingiz qabul qilindi. U bizga dars sifatini yaxshilashga yordam beradi.</p>
          <button className="btn wide" onClick={() => location.reload()}>Darsga qayta kirish</button>
        </div>
      </div>
    );

  return (
    <div className="page center">
      <div className="card narrow">
        <h1>{info?.title || "Jonli dars"}</h1>
        <label className="label">Ismingiz</label>
        <input className="input big" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && join()} placeholder="Ism va familiya" />
        <button className="btn primary wide big" disabled={phase === "joining"} onClick={join}>
          {phase === "joining" ? "Ulanmoqda…" : "Darsga kirish"}
        </button>
        {err && <p className="error">{err}</p>}
        {info?.fallbackUrl && (
          <a className={"btn wide " + (err ? "primary" : "ghost")} href={info.fallbackUrl} target="_blank" rel="noopener">
            {err ? "Zoom orqali darsga kirish" : "Ulanib bo‘lmayaptimi? Zoom orqali kiring"}
          </a>
        )}
        <p className="muted small">Kirganingizda mikrofoningiz o‘chiq bo‘ladi. O‘qituvchi so‘z berganda yoqiladi.</p>
        <SavedRecordings />
      </div>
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
type Chat = { from: string; text: string; at: number; mine?: boolean };

function Classroom({ room, me, roomId, linkKey, onLeave }: { room: Room; me: Joined; roomId: string; linkKey: string; onLeave: (note?: string) => void }) {
  const [, tick] = useReducer((x) => x + 1, 0);
  const teacher = me.role === "teacher";
  const [panel, setPanel] = useState<"" | "chat" | "people" | "teacher">("");
  const [chat, setChat] = useState<Chat[]>([]);
  const [unread, setUnread] = useState(0);
  const [hands, setHands] = useState<Record<string, boolean>>({});
  const [myHand, setMyHand] = useState(false);
  const [toasts, setToasts] = useState<{ id: number; text: string }[]>([]);
  const [qa, setQa] = useState(false);
  const [busy, setBusy] = useState("");
  const [fallback, setFallback] = useState<string | null>(null);
  const recorder = useMemo(() => (teacher ? new LessonRecorder() : null), [teacher]);
  const [startedAt] = useState(Date.now());
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const myHandRef = useRef(myHand);
  myHandRef.current = myHand;

  const toast = (text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  };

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
        if (teacher) return;
        if (msg.type === "muted-all") toast("O‘qituvchi barcha mikrofonlarni o‘chirdi");
        if (msg.type === "unmute-all" || msg.type === "unmute-you") {
          room.localParticipant
            .setMicrophoneEnabled(true)
            .then(() => toast(msg.type === "unmute-all" ? "Savol-javob: mikrofoningiz yoqildi" : "O‘qituvchi sizga so‘z berdi — mikrofon yoqildi"))
            .catch(() => toast("Mikrofonga ruxsat bering (brauzer sozlamasida)"));
          // Qo'l tushirilganini boshqalarga ham yuboramiz (aks holda ularda ✋ qolib ketardi).
          if (myHandRef.current) send("hand", { up: false });
          setMyHand(false);
        }
        return;
      }
      if (!p) return;
      if (topic === "chat" && typeof msg.text === "string") {
        setChat((c) => [...c.slice(-199), { from: p.name || "—", text: msg.text.slice(0, 1000), at: Date.now() }]);
        if (panelRef.current !== "chat") setUnread((u) => u + 1);
      }
      if (topic === "hand") {
        setHands((h) => ({ ...h, [p.identity]: !!msg.up }));
        if (teacher && msg.up) toast(`✋ ${p.name} qo‘l ko‘tardi`);
      }
    };
    const onJoin = (p: RemoteParticipant) => {
      tick();
      if (myHandRef.current) send("hand", { up: true }, [p.identity]);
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
      onLeave(reason === DisconnectReason.ROOM_DELETED ? "O‘qituvchi darsni yakunladi" : "Ulanish uzildi");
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
      RoomEvent.TrackStreamStateChanged,
    ])
      events.push([ev, tick]);
    for (const [ev, fn] of events) room.on(ev, fn as any);

    // Telefon ekrani dars paytida o'chib qolmasin.
    let lock: any;
    (navigator as any).wakeLock?.request("screen").then((l: any) => (lock = l)).catch(() => undefined);
    const clock = setInterval(tick, 1000);
    return () => {
      // Ulanish kutilmaganda uzilsa ham yozuv yo'qolmasin: to'xtatib saqlaymiz.
      if (recorder && recorder.state !== "idle" && recorder.state !== "saving") recorder.stop().catch(() => undefined);
      for (const [ev, fn] of events) room.off(ev, fn as any);
      clearInterval(clock);
      lock?.release?.().catch(() => undefined);
      audioBox.remove();
    };
  }, [room]);

  const send = (topic: string, data: object, to?: string[]) =>
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(data)), { reliable: true, topic, ...(to ? { destinationIdentities: to } : {}) }).catch(() => undefined);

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

  /* ---------- Amallar ---------- */
  const guard = async (tag: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(tag);
    try {
      await fn();
    } catch (e: any) {
      toast(e?.message || "Bajarib bo‘lmadi");
    } finally {
      setBusy("");
      tick();
    }
  };
  const mic = () =>
    guard("mic", () => lp.setMicrophoneEnabled(!lp.isMicrophoneEnabled).catch(() => Promise.reject(new Error("Mikrofonga ruxsat bering (brauzer sozlamasida)"))));
  const cam = () => guard("cam", () => lp.setCameraEnabled(!lp.isCameraEnabled).catch(() => Promise.reject(new Error("Kameraga ruxsat bering (brauzer sozlamasida)"))));
  const screen = () =>
    guard("screen", () =>
      lp
        .setScreenShareEnabled(!lp.isScreenShareEnabled, {
          audio: true,
          contentHint: "detail",
          resolution: { width: 1920, height: 1080, frameRate: 15 },
          selfBrowserSurface: "exclude",
          surfaceSwitching: "include",
          systemAudio: "include",
        })
        .catch((e) => (e?.name === "NotAllowedError" ? undefined : Promise.reject(new Error("Ekranni ulashib bo‘lmadi")))),
    );
  const hand = () => {
    const up = !myHand;
    setMyHand(up);
    send("hand", { up });
  };
  const teacherCall = (path: string, body: object = {}) => api(`/api/room/${roomId}/${path}`, { key: linkKey, ...body });
  const muteAll = () => guard("muteall", async () => {
    await teacherCall("mute-all");
    toast("Barcha mikrofonlar o‘chirildi");
  });
  const toggleQa = () =>
    guard("qa", async () => {
      if (!qa) {
        if (recorder?.state === "recording") recorder.pause();
        await teacherCall("unmute-all");
        setQa(true);
        toast("Savol-javob boshlandi: o‘quvchilar mikrofoni yoqildi" + (recorder && recorder.state !== "idle" ? ", yozuv pauzada" : ""));
      } else {
        await teacherCall("mute-all");
        if (recorder?.state === "paused") recorder.resume();
        setQa(false);
        toast("Savol-javob tugadi" + (recorder && recorder.state !== "idle" ? ", yozuv davom etyapti" : ""));
      }
    });
  const giveWord = (identity: string, on: boolean) =>
    guard("word", async () => {
      await teacherCall("speaker", { identity, on });
      if (on) setHands((h) => ({ ...h, [identity]: false }));
    });
  const recToggle = () =>
    guard("rec", async () => {
      if (!recorder) return;
      if (recorder.state === "idle") {
        await recorder.start(me.title);
        tick();
        toast("Yozuv boshlandi");
      } else if (recorder.state === "recording") recorder.pause();
      else if (recorder.state === "paused") recorder.resume();
    });
  const recStop = () =>
    guard("recstop", async () => {
      await recorder?.stop();
      toast("Yozuv saqlandi (Yuklab olinganlar papkasida)");
    });
  const moveToZoom = () =>
    guard("fallback", async () => {
      if (!confirm("Hamma ishtirokchilarga «Zoom’ga o‘ting» oynasi chiqadi. Davom etasizmi?")) return;
      if (recorder && recorder.state !== "idle") await recorder.stop();
      const r = await teacherCall("fallback");
      setFallback(r.url);
    });
  const share = async () => {
    const url = me.shareUrl;
    try {
      if (navigator.share) await navigator.share({ title: me.title, text: `«${me.title}» jonli darsiga qo‘shiling`, url });
      else {
        await navigator.clipboard.writeText(url);
        toast("Havola nusxalandi — istalgan odamga yuborishingiz mumkin");
      }
    } catch {
      /* foydalanuvchi bekor qildi */
    }
  };
  const endLesson = () =>
    guard("end", async () => {
      if (!confirm("Darsni hamma uchun yakunlaysizmi?")) return;
      if (recorder && recorder.state !== "idle") await recorder.stop();
      await teacherCall("end");
      onLeave("Dars yakunlandi");
    });
  const leave = async () => {
    if (recorder && recorder.state !== "idle") {
      if (!confirm("Yozuv davom etyapti. Chiqsangiz, yozuv to‘xtatilib saqlanadi. Chiqasizmi?")) return;
      await recorder.stop();
    }
    onLeave();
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
  const mobile = window.innerWidth < 700;
  const maxTiles = screenShown ? (mobile ? 2 : 5) : mobile ? 6 : 12;
  const tiles = ordered.slice(0, maxTiles);
  const hidden = people.length - tiles.length;
  const handCount = Object.values(hands).filter(Boolean).length;
  const state = room.state;
  const elapsed = Math.floor((Date.now() - startedAt) / 1000);
  const fmt = (s: number) => `${Math.floor(s / 3600) ? Math.floor(s / 3600) + ":" : ""}${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  const canScreen = teacher && !!navigator.mediaDevices?.getDisplayMedia;
  const recUnsupported = teacher ? recorderSupport() : null;

  return (
    <div className="room">
      <header className="topbar">
        <div className="title">
          <QualityDot q={lp.connectionQuality} />
          <b>{me.title}</b>
        </div>
        <div className="row">
          {recorder && recorder.state !== "idle" && (
            <span className={"rec " + recorder.state}>{recorder.state === "paused" ? "⏸ Pauza" : recorder.state === "saving" ? "Saqlanmoqda…" : "● REC"} {mb(recorder.bytes)}</span>
          )}
          {qa && <span className="pill">Savol-javob</span>}
          <span className="muted">{fmt(elapsed)}</span>
          <span className="muted">👥 {people.length}</span>
        </div>
      </header>

      <main className={"stage" + (screenShown ? " with-screen" : "")}>
        {screenShown && (
          <div className="screen" ref={screenRef} onDoubleClick={fullscreen}>
            <VideoView track={screenShown} fit="contain" />
            <span className="tag">{teacherP?.name} ekrani</span>
            <button className="fs-btn" onClick={fullscreen} aria-label="To‘liq ekran">⛶ To‘liq ekran</button>
          </div>
        )}
        <div className={screenShown ? "strip" : "grid n" + Math.min(tiles.length, 12)}>
          {tiles.map((p) => (
            <Tile key={p.identity} p={p} me={p === lp} hand={!!hands[p.identity]} />
          ))}
          {hidden > 0 && <div className="tile more">+{hidden}</div>}
        </div>
      </main>

      {(state === ConnectionState.Reconnecting || state === ConnectionState.SignalReconnecting || lp.connectionQuality === ConnectionQuality.Lost) && (
        <div className="overlay">Internet uzildi. Qayta ulanmoqda…</div>
      )}
      {!room.canPlaybackAudio && (
        <button className="overlay btn primary big" onClick={() => room.startAudio()}>🔊 Ovozni yoqish uchun bosing</button>
      )}

      {fallback && (
        <div className="modal-back">
          <div className="modal">
            <h2>Dars Zoom’ga ko‘chirildi</h2>
            <p className="muted">{teacher ? "O‘quvchilarga xabar yuborildi. Zoom darsini oching." : "O‘qituvchi darsni Zoom’da davom ettiradi. Quyidagi tugmani bosing."}</p>
            <a className="btn primary big wide" href={fallback} target="_blank" rel="noopener" onClick={() => setTimeout(() => onLeave("Dars Zoom’ga ko‘chirildi"), 800)}>
              Zoom’ga o‘tish
            </a>
            <button className="btn ghost wide" onClick={() => setFallback(null)}>Shu yerda qolish</button>
          </div>
        </div>
      )}

      <div className="toasts">
        {toasts.map((t) => (
          <div className="toast" key={t.id}>{t.text}</div>
        ))}
      </div>

      {panel && (
        <PanelGuard onClose={() => setPanel("")}>
        <aside className="panel">
          <div className="row between panel-head">
            <b>{panel === "chat" ? "Chat" : panel === "people" ? `Ishtirokchilar (${people.length})` : "O‘qituvchi boshqaruvi"}</b>
            <button className="btn small" onClick={() => setPanel("")}>✕</button>
          </div>
          {panel === "chat" && <ChatPanel chat={chat} onSend={(text) => { send("chat", { text }); setChat((c) => [...c, { from: "Siz", text, at: Date.now(), mine: true }]); }} />}
          {panel === "people" && (
            <div className="people">
              <button className="btn wide small" onClick={share}>🔗 Darsga taklif qilish (havolani ulashish)</button>
              {[...people].sort((a, b) => Number(!!hands[b.identity]) - Number(!!hands[a.identity])).map((p) => (
                <div className="person" key={p.identity}>
                  <span>{hands[p.identity] ? "✋ " : ""}{p.name}{p === lp ? " (siz)" : ""}{roleOf(p) === "teacher" ? " · o‘qituvchi" : ""}</span>
                  <span className="row">
                    <span>{p.isMicrophoneEnabled ? "🎙" : "🔇"}</span>
                    {teacher && p !== lp && roleOf(p) !== "teacher" && (
                      p.isMicrophoneEnabled
                        ? <button className="btn small" onClick={() => giveWord(p.identity, false)}>Ovozini o‘chirish</button>
                        : <button className="btn small primary" onClick={() => giveWord(p.identity, true)}>So‘z berish</button>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
          {panel === "teacher" && teacher && (
            <div className="tpanel">
              <button className="btn wide" onClick={share}>🔗 O‘quvchilar havolasini ulashish</button>
              <button className="btn wide" disabled={!!busy} onClick={muteAll}>🔇 Hammaning mikrofonini o‘chirish</button>
              <button className={"btn wide " + (qa ? "primary" : "")} disabled={!!busy} onClick={toggleQa}>
                {qa ? "✔ Savol-javobni tugatish (yozuv davom etadi)" : "🙋 Savol-javob (hammaga mikrofon, yozuv pauza)"}
              </button>
              <hr />
              {recUnsupported ? (
                <p className="error small">{recUnsupported}</p>
              ) : (
                <>
                  <button className="btn wide" disabled={!!busy || recorder?.state === "saving"} onClick={recToggle}>
                    {recorder?.state === "idle" ? "⏺ Yozuvni boshlash" : recorder?.state === "recording" ? "⏸ Yozuvni pauza qilish" : "▶ Yozuvni davom ettirish"}
                  </button>
                  {recorder && recorder.state !== "idle" && (
                    <button className="btn wide" disabled={!!busy} onClick={recStop}>⏹ Yozuvni to‘xtatib saqlash</button>
                  )}
                  <p className="muted small">Yozuv kompyuteringizda saqlanadi: ekran (bo‘lmasa kamerangiz) va barcha ovozlar. Brauzer yopilib qolsa ham yozilgan qism yo‘qolmaydi.</p>
                </>
              )}
              <hr />
              {me.fallbackUrl ? (
                <button className="btn wide" disabled={!!busy} onClick={moveToZoom}>🔁 Sifat yomon — hammani Zoom’ga o‘tkazish</button>
              ) : (
                <p className="muted small">Zaxira Zoom havolasi kiritilmagan. Admin sahifasida qo‘shsangiz, bu yerda «Zoom’ga o‘tkazish» tugmasi paydo bo‘ladi.</p>
              )}
              <button className="btn wide danger" disabled={!!busy} onClick={endLesson}>Darsni hamma uchun yakunlash</button>
            </div>
          )}
        </aside>
        </PanelGuard>
      )}

      <footer className="controls">
        <Ctl on={lp.isMicrophoneEnabled} label={lp.isMicrophoneEnabled ? "Mikrofon" : "Ovozsiz"} icon={lp.isMicrophoneEnabled ? "🎙" : "🔇"} onClick={mic} danger={!lp.isMicrophoneEnabled} />
        <Ctl on={lp.isCameraEnabled} label="Kamera" icon={lp.isCameraEnabled ? "📷" : "🚫"} onClick={cam} />
        {canScreen && <Ctl on={lp.isScreenShareEnabled} label={lp.isScreenShareEnabled ? "To‘xtatish" : "Ekran"} icon="🖥" onClick={screen} />}
        {!teacher && <Ctl on={myHand} label={myHand ? "Tushirish" : "Qo‘l"} icon="✋" onClick={hand} />}
        <Ctl label="Chat" icon="💬" badge={unread} onClick={() => { setPanel(panel === "chat" ? "" : "chat"); setUnread(0); }} />
        <Ctl label="Odamlar" icon="👥" badge={teacher ? handCount : 0} onClick={() => setPanel(panel === "people" ? "" : "people")} />
        {teacher && <Ctl label="Boshqaruv" icon="⚙" onClick={() => setPanel(panel === "teacher" ? "" : "teacher")} />}
        <Ctl label="Chiqish" icon="⏏" danger onClick={leave} />
      </footer>
    </div>
  );
}

function Ctl({ label, icon, onClick, on, danger, badge }: { label: string; icon: string; onClick: () => void; on?: boolean; danger?: boolean; badge?: number }) {
  return (
    <button className={"ctl" + (on ? " on" : "") + (danger ? " danger" : "")} onClick={onClick}>
      <span className="ico">{icon}{badge ? <i className="badge">{badge}</i> : null}</span>
      <span className="lbl">{label}</span>
    </button>
  );
}

function QualityDot({ q }: { q: ConnectionQuality }) {
  const cls = q === ConnectionQuality.Excellent || q === ConnectionQuality.Good ? "good" : q === ConnectionQuality.Poor ? "poor" : q === ConnectionQuality.Lost ? "lost" : "unknown";
  const text = cls === "good" ? "Internet yaxshi" : cls === "poor" ? "Internet sust" : cls === "lost" ? "Internet uzildi" : "";
  return <span className={"qdot " + cls} title={text} />;
}

function Tile({ p, me, hand }: { p: Participant; me: boolean; hand: boolean }) {
  const pub = p.getTrackPublication(Track.Source.Camera);
  const track = pub?.track && !pub.isMuted ? pub.track : null;
  const initials = (p.name || "?").split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  return (
    <div className={"tile" + (p.isSpeaking ? " speaking" : "")}>
      {track ? <VideoView track={track} fit="cover" mirror={me && p instanceof LocalParticipant} /> : <div className="avatar">{initials}</div>}
      <span className="tag">
        {hand ? "✋ " : ""}
        {p.isMicrophoneEnabled ? "" : "🔇 "}
        {p.name}
        {me ? " (siz)" : ""}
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

function ChatPanel({ chat, onSend }: { chat: Chat[]; onSend: (t: string) => void }) {
  const [text, setText] = useState("");
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Diqqat: qavslar shart — yangi Chrome'da scrollIntoView Promise qaytaradi, React uni "tozalash funksiyasi" deb chaqirib yiqilardi.
    end.current?.scrollIntoView({ block: "end" });
  }, [chat.length]);
  const go = () => {
    const t = text.trim();
    if (!t) return;
    onSend(t.slice(0, 1000));
    setText("");
  };
  return (
    <div className="chat">
      <div className="msgs">
        {chat.length === 0 && <p className="muted small">Xabarlar shu yerda ko‘rinadi.</p>}
        {chat.map((m, i) => (
          <div className={"msg" + (m.mine ? " mine" : "")} key={i}>
            <b>{m.from}</b>
            <span>{m.text}</span>
          </div>
        ))}
        <div ref={end} />
      </div>
      <div className="row">
        <input className="input grow" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && go()} placeholder="Xabar yozing…" />
        <button className="btn primary" onClick={go}>➤</button>
      </div>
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
      <div className="card narrow">
        {note && <p className="pill">{note}</p>}
        <h1>Dars sifati qanday bo‘ldi?</h1>
        <p className="muted">Ovoz, ekran va ulanishni Zoom bilan solishtirib baholang.</p>
        <div className="stars">
          {[1, 2, 3, 4, 5].map((n) => (
            <button key={n} className={"star" + (n <= score ? " on" : "")} onClick={() => setScore(n)} aria-label={labels[n]}>★</button>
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
          className="btn primary wide big"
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
