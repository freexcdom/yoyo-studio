import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import completionUrl from "./assets/notification-completion.mp3";
import inputUrl from "./assets/notification-input.mp3";
import uiClickUrl from "./assets/snap-shot-click.mp3";
import uiWhooshUrl from "./assets/snap-shot-whoosh.mp3";

type NotificationMode = ClientSettings["notificationMode"];
export const NOTIFICATION_MODE_LABELS = {
  off: msg("Off", { $context: "notification setting, no notifications or sound" }),
  notifications: msg("Notifications only"),
  sound: msg("Sound only"),
  "notifications-and-sound": msg("Notifications with sound"),
} satisfies Record<NotificationMode, string>;

export function hasNotificationSound(mode: NotificationMode) {
  return mode === "sound" || mode === "notifications-and-sound";
}

export function hasDesktopNotifications(mode: NotificationMode) {
  return mode === "notifications" || mode === "notifications-and-sound";
}

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/** Windows drops toast notifications with the 73-character environment/thread tag. */
export function threadNotificationTag(environmentId: EnvironmentId, threadId: ThreadId): string {
  const key = `${environmentId}:${threadId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

let originalFavicon: HTMLLinkElement | undefined;
let badgeFavicon: HTMLLinkElement | undefined;

export function setNotificationBadge(count: number) {
  const bridge = window.desktopBridge;
  let image: string | null = null;
  if (count > 0 && (!bridge || bridge.getClientPlatform() === "win32")) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d");
    if (context) {
      context.fillStyle = "#e5484d";
      context.beginPath();
      context.arc(32, 32, 28, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = "white";
      context.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(count > 9 ? "9+" : String(count), 32, 34);
      image = canvas.toDataURL("image/png");
    }
  }
  if (!bridge) {
    if (image) {
      if (!badgeFavicon) {
        originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
        badgeFavicon = document.createElement("link");
        badgeFavicon.rel = "icon";
        badgeFavicon.type = "image/png";
        badgeFavicon.sizes.value = "64x64";
        originalFavicon?.remove();
        document.head.append(badgeFavicon);
      }
      badgeFavicon.href = image;
    } else if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
  }
  void bridge?.setNotificationBadge({ count, image }).catch(() => undefined);
}

let audioContext: AudioContext | undefined;
let audioUnlocked = false;
const buffers = new Map<string, Promise<AudioBuffer>>();
/** When each sound's current playback ends, on the audio context's clock. */
const playingUntil = new Map<string, number>();
const AUDIO_IDLE_MS = 1_800;
let audioWork = 0;
let audibleUntil = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let suspending: Promise<void> | undefined;

function scheduleAudioIdle(context: AudioContext): void {
  if (audioWork !== 0 || context.state !== "running") return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(
    () => {
      idleTimer = undefined;
      if (audioWork !== 0 || context.state !== "running") return;
      if (context.currentTime < audibleUntil) {
        scheduleAudioIdle(context);
        return;
      }
      suspending = context
        .suspend()
        .catch(() => undefined)
        .finally(() => {
          suspending = undefined;
        });
    },
    AUDIO_IDLE_MS + Math.max(0, audibleUntil - context.currentTime) * 1000,
  );
}

function beginAudioWork(context: AudioContext): () => void {
  clearTimeout(idleTimer);
  idleTimer = undefined;
  audioWork += 1;
  return () => {
    audioWork -= 1;
    scheduleAudioIdle(context);
  };
}

async function resumeAudio(context: AudioContext): Promise<void> {
  if (suspending) await suspending;
  if (context.state === "suspended") await context.resume().catch(() => undefined);
  if (context.state === "running") audioUnlocked = true;
}

function loadNotificationBuffer(context: AudioContext, url: string): Promise<AudioBuffer> {
  let buffer = buffers.get(url);
  if (!buffer) {
    buffer = fetch(url)
      .then((response) => response.arrayBuffer())
      .then((data) => context.decodeAudioData(data))
      .catch((error: unknown) => {
        buffers.delete(url);
        throw error;
      });
    buffers.set(url, buffer);
  }
  return buffer;
}

/** Called from a gesture so browsers allow later background playback. */
export function unlockNotificationAudio() {
  if (typeof AudioContext === "undefined") return;
  try {
    if (audioUnlocked) return;
    const firstUnlock = audioContext === undefined;
    const context = (audioContext ??= new AudioContext());
    const finish = beginAudioWork(context);
    // Fetch and decode during interaction so the first alert or UI cue plays without a load.
    void Promise.allSettled([
      resumeAudio(context),
      ...(firstUnlock
        ? [completionUrl, inputUrl, uiClickUrl, uiWhooshUrl].map((url) =>
            loadNotificationBuffer(context, url),
          )
        : []),
    ]).then(finish);
  } catch {
    // Restricted or unavailable audio backends must never break keyboard navigation.
  }
}

/** UI cues repeat on rapid keyboard input, so they only coalesce a short burst, not their full length. */
const UI_FEEDBACK_COALESCE_SECONDS = 0.15;

async function playBuffer(
  url: string,
  shouldPlay: () => boolean,
  coalesceSeconds: (decoded: AudioBuffer) => number,
) {
  if (!audioContext || !shouldPlay()) return;
  const context = audioContext;
  const finish = beginAudioWork(context);
  try {
    await resumeAudio(context);
    if (context.state !== "running" || !shouldPlay()) return;
    const decoded = await loadNotificationBuffer(context, url);
    if (!shouldPlay() || context.state !== "running") return;
    // Coalesce same-sound bursts after decode to avoid clipping; each sound keeps its own slot.
    if (context.currentTime < (playingUntil.get(url) ?? 0)) return;
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(context.destination);
    source.onended = () => source.disconnect();
    source.start();
    audibleUntil = Math.max(audibleUntil, context.currentTime + decoded.duration);
    playingUntil.set(url, context.currentTime + coalesceSeconds(decoded));
  } catch {
    // A failed load is retried on the next play.
  } finally {
    finish();
  }
}

export async function playNotificationSound(
  kind: "completion" | "input",
  shouldPlay: () => boolean,
) {
  await playBuffer(
    kind === "completion" ? completionUrl : inputUrl,
    shouldPlay,
    (decoded) => decoded.duration,
  );
}

/** Tactile cue for approvals and picks; pass a `shouldPlay` that reads the notification sound setting. */
export async function playUiFeedbackSound(kind: "click" | "whoosh", shouldPlay: () => boolean) {
  await playBuffer(kind === "click" ? uiClickUrl : uiWhooshUrl, shouldPlay, (decoded) =>
    Math.min(decoded.duration, UI_FEEDBACK_COALESCE_SECONDS),
  );
}

const ROOM_SUMMON_CHORD_KEY = "__room_summon_chord__";
const ROOM_SUMMON_COALESCE_SECONDS = 0.28;
const ROOM_SUMMON_CHORDS = {
  classic: [349.23, 523.25, 659.25, 1046.5],
  running: [392, 523.25, 783.99],
  approval: [440, 554.37, 659.25],
} as const;

/** Synthesizes a brief glass chime chord when summoning group chat via hotkey; honors mute setting. */
export async function playRoomSummonChord(
  tone: keyof typeof ROOM_SUMMON_CHORDS,
  shouldPlay: () => boolean,
) {
  if (!shouldPlay() || typeof AudioContext === "undefined") return;
  let finish: (() => void) | undefined;
  try {
    audioContext ??= new AudioContext();
    const context = audioContext;
    finish = beginAudioWork(context);
    await resumeAudio(context);
    if (context.state !== "running" || !shouldPlay()) return;
    const now = context.currentTime;
    if (now < (playingUntil.get(ROOM_SUMMON_CHORD_KEY) ?? 0)) return;
    playingUntil.set(ROOM_SUMMON_CHORD_KEY, now + ROOM_SUMMON_COALESCE_SECONDS);

    const master = context.createGain();
    master.gain.setValueAtTime(0.07, now);
    master.connect(context.destination);

    const notes = ROOM_SUMMON_CHORDS[tone];
    audibleUntil = Math.max(audibleUntil, now + (notes.length - 1) * 0.036 + 0.34);
    let playingNotes = notes.length;
    notes.forEach((frequency, index) => {
      const osc = context.createOscillator();
      const gain = context.createGain();
      const start = now + index * 0.036;
      osc.type = "sine";
      osc.frequency.setValueAtTime(frequency, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.32, start + 0.022);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.32);
      osc.connect(gain);
      gain.connect(master);
      osc.onended = () => {
        osc.disconnect();
        gain.disconnect();
        if (--playingNotes === 0) master.disconnect();
      };
      osc.start(start);
      osc.stop(start + 0.34);
    });
  } catch {
    // Headless or restricted audio contexts fail silently.
  } finally {
    finish?.();
  }
}
