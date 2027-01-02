// Har bir ishtirokchining ulanish sifatini o'lchaydi — "Zoom'dan past emas"ni raqam bilan tekshirish uchun.
import { ConnectionQuality, Room, RoomEvent, Track } from "livekit-client";

type Acc = { lost: number; received: number; concealed: number; silent: number; samples: number; freezes: number; freezeSec: number; jitterSum: number; jitterN: number };

export class QualityMeter {
  private started = Date.now();
  private level: ConnectionQuality = ConnectionQuality.Unknown;
  private since = Date.now();
  private secs: Record<string, number> = { excellent: 0, good: 0, poor: 0, lost: 0, unknown: 0 };
  private reconnects = 0;
  private perTrack = new Map<string, Acc>();
  private timer?: ReturnType<typeof setInterval>;
  private rtt: number[] = [];

  constructor(private room: Room) {
    room.on(RoomEvent.ConnectionQualityChanged, (q, p) => {
      if (p.identity !== room.localParticipant.identity) return;
      this.flushLevel();
      this.level = q;
    });
    room.on(RoomEvent.Reconnecting, () => this.reconnects++);
    this.timer = setInterval(() => this.sample().catch(() => undefined), 10_000);
  }

  private flushLevel() {
    const now = Date.now();
    this.secs[this.level] = (this.secs[this.level] || 0) + (now - this.since) / 1000;
    this.since = now;
  }

  /** Qabul qilinayotgan ovoz va ekran/video oqimlari statistikasi (kumulyativ — oxirgi qiymat olinadi). */
  private async sample() {
    for (const p of this.room.remoteParticipants.values()) {
      for (const pub of p.trackPublications.values()) {
        const t = pub.track;
        if (!t) continue;
        const report = await t.getRTCStatsReport();
        report?.forEach((s: any) => {
          if (s.type === "candidate-pair" && s.nominated && typeof s.currentRoundTripTime === "number") this.rtt.push(s.currentRoundTripTime * 1000);
          if (s.type !== "inbound-rtp") return;
          const acc: Acc = {
            lost: Math.max(0, s.packetsLost || 0),
            received: s.packetsReceived || 0,
            concealed: s.concealedSamples || 0,
            silent: s.silentConcealedSamples || 0,
            samples: s.totalSamplesReceived || 0,
            freezes: s.freezeCount || 0,
            freezeSec: s.totalFreezesDuration || 0,
            jitterSum: s.jitter || 0,
            jitterN: s.jitter != null ? 1 : 0,
          };
          this.perTrack.set(`${t.kind}:${s.ssrc}:${pub.trackSid}`, acc);
        });
      }
    }
    if (this.rtt.length > 500) this.rtt = this.rtt.slice(-500);
  }

  async report() {
    await this.sample().catch(() => undefined);
    this.flushLevel();
    let aLost = 0, aRecv = 0, conc = 0, samp = 0, vFreeze = 0, vFreezeSec = 0, jit = 0, jitN = 0;
    for (const [k, a] of this.perTrack) {
      if (k.startsWith(Track.Kind.Audio)) {
        aLost += a.lost;
        aRecv += a.received;
        // Jimlik paytidagi (DTX) to'ldirish uzilish emas — faqat eshitiladigan uzilishni sanaymiz.
        conc += Math.max(0, a.concealed - a.silent);
        samp += a.samples;
        jit += a.jitterSum;
        jitN += a.jitterN;
      } else {
        vFreeze += a.freezes;
        vFreezeSec += a.freezeSec;
      }
    }
    const total = Object.values(this.secs).reduce((s, v) => s + v, 0) || 1;
    const pct = (v: number) => Math.round((v / total) * 100);
    const rtt = [...this.rtt].sort((a, b) => a - b);
    const ua = navigator.userAgent;
    return {
      device: /Android|iPhone|iPad|Mobile/i.test(ua) ? "telefon" : "kompyuter",
      browser: /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : /Firefox\//.test(ua) ? "Firefox" : "boshqa",
      os: /Android/i.test(ua) ? "Android" : /iPhone|iPad/i.test(ua) ? "iOS" : /Windows/i.test(ua) ? "Windows" : /Mac OS/i.test(ua) ? "macOS" : "boshqa",
      minutes: Math.round((Date.now() - this.started) / 60000),
      excellentPct: pct(this.secs.excellent),
      goodPct: pct(this.secs.good),
      poorPct: pct(this.secs.poor),
      lostPct: pct(this.secs.lost),
      reconnects: this.reconnects,
      audioLossPct: aRecv + aLost ? Math.round((aLost / (aRecv + aLost)) * 1000) / 10 : null,
      audioGlitchPct: samp ? Math.round((conc / samp) * 1000) / 10 : null,
      jitterMs: jitN ? Math.round((jit / jitN) * 1000) : null,
      rttMs: rtt.length ? Math.round(rtt[Math.floor(rtt.length / 2)]) : null,
      videoFreezes: vFreeze,
      videoFreezeSec: Math.round(vFreezeSec),
    };
  }

  private prev = { aLost: 0, aRecv: 0, conc: 0, samp: 0, freezes: 0, reconnects: 0 };
  /** Oxirgi pulsdan beri o'zgarish (jonli kuzatuv uchun, har ~30 soniyada). */
  async pulse() {
    await this.sample().catch(() => undefined);
    let aLost = 0, aRecv = 0, conc = 0, samp = 0, freezes = 0;
    for (const [k, a] of this.perTrack) {
      if (k.startsWith(Track.Kind.Audio)) {
        aLost += a.lost;
        aRecv += a.received;
        conc += Math.max(0, a.concealed - a.silent);
        samp += a.samples;
      } else freezes += a.freezes;
    }
    const d = { aLost: aLost - this.prev.aLost, aRecv: aRecv - this.prev.aRecv, conc: conc - this.prev.conc, samp: samp - this.prev.samp };
    const out = {
      q: this.level,
      rtt: this.rtt.length ? Math.round(this.rtt.slice(-6).sort((a, b) => a - b)[Math.min(2, this.rtt.slice(-6).length - 1)]) : null,
      loss: d.aRecv + d.aLost > 0 ? Math.max(0, (100 * d.aLost) / (d.aRecv + d.aLost)) : null,
      glitch: d.samp > 0 ? Math.max(0, (100 * d.conc) / d.samp) : null,
      freezes: Math.max(0, freezes - this.prev.freezes),
      reconnects: this.reconnects - this.prev.reconnects,
      device: /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ? "telefon" : "kompyuter",
    };
    this.prev = { aLost, aRecv, conc, samp, freezes, reconnects: this.reconnects };
    return out;
  }

  stop() {
    clearInterval(this.timer);
  }
}
