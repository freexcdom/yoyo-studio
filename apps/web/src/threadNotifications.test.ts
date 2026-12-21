import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = { currentTime: 0, started: 0, resumed: 0, suspended: 0 };

class FakeAudioContext {
  state = "running";
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    this.state = "running";
    audio.resumed++;
    return Promise.resolve();
  }
  suspend() {
    this.state = "suspended";
    audio.suspended++;
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return {
      buffer: null,
      connect() {},
      start() {
        audio.started += 1;
      },
    };
  }
  createGain() {
    return {
      gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {},
      disconnect() {},
    };
  }
  createOscillator() {
    return {
      type: "",
      frequency: { setValueAtTime() {} },
      connect() {},
      disconnect() {},
      start() {
        audio.started++;
      },
      stop() {},
    };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  audio.currentTime = 0;
  audio.started = 0;
  audio.resumed = 0;
  audio.suspended = 0;
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("playNotificationSound", () => {
  it("sleeps after preloading and wakes for the next sound", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await vi.advanceTimersByTimeAsync(1_799);
    expect(audio.suspended).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(audio.suspended).toBe(1);
    await playNotificationSound("completion", () => true);
    expect(audio.resumed).toBe(1);
    expect(audio.started).toBe(1);
    audio.currentTime = SOUND_SECONDS;
    await vi.advanceTimersByTimeAsync(2_400);
    expect(audio.suspended).toBe(2);
  });

  it("extends the idle deadline for overlapping sounds", async () => {
    const { playUiFeedbackSound } = await loadUnlocked();
    await playUiFeedbackSound("click", () => true);
    await vi.advanceTimersByTimeAsync(250);
    audio.currentTime = 0.25;
    await playUiFeedbackSound("click", () => true);
    expect(audio.started).toBe(2);
    audio.currentTime = 0.25 + SOUND_SECONDS;
    await vi.advanceTimersByTimeAsync(2_150);
    expect(audio.suspended).toBe(0);
    await vi.advanceTimersByTimeAsync(251);
    expect(audio.suspended).toBe(1);
  });

  it("waits for the last note of a room summon before starting the idle window", async () => {
    const { playRoomSummonChord } = await import("./threadNotifications");
    await playRoomSummonChord("classic", () => true);
    expect(audio.started).toBe(4);
    audio.currentTime = 0.4481;
    await vi.advanceTimersByTimeAsync(2_200);
    expect(audio.suspended).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(audio.suspended).toBe(1);
  });
  it("preloads every sound on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound, playUiFeedbackSound } =
      await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(4);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    await playUiFeedbackSound("click", () => true);
    await playUiFeedbackSound("whoosh", () => true);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(audio.started).toBe(4);
  });

  it("retries failed preloads on an alert rather than every gesture", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(4);

    unlockNotificationAudio();
    expect(fetch).toHaveBeenCalledTimes(4);

    vi.mocked(fetch).mockResolvedValue(new Response(new ArrayBuffer(0)));
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(audio.started).toBe(1);
  });

  it("plays one sound for threads that complete together", async () => {
    const { playNotificationSound } = await loadUnlocked();

    await Promise.all(
      Array.from({ length: 4 }, () => playNotificationSound("completion", () => true)),
    );

    expect(audio.started).toBe(1);
  });

  it("still plays an input alert over a completion sound", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);

    await playNotificationSound("input", () => true);

    expect(audio.started).toBe(2);
  });

  it("leaves the slot free when a sound is turned off before it plays", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => false);

    await playNotificationSound("completion", () => true);

    expect(audio.started).toBe(1);
  });
});

describe("playUiFeedbackSound", () => {
  it("coalesces a burst of clicks but plays again once the short window passes", async () => {
    const { playUiFeedbackSound } = await loadUnlocked();
    await Promise.all(Array.from({ length: 3 }, () => playUiFeedbackSound("click", () => true)));
    expect(audio.started).toBe(1);

    audio.currentTime = 0.1;
    await playUiFeedbackSound("click", () => true);
    expect(audio.started).toBe(1);

    // Well before the 0.6s clip ends, so a rapid approval still gets its own click.
    audio.currentTime = 0.16;
    await playUiFeedbackSound("click", () => true);
    expect(audio.started).toBe(2);
  });

  it("stays silent when the sound setting is off", async () => {
    const { playUiFeedbackSound } = await loadUnlocked();
    await playUiFeedbackSound("click", () => false);
    await playUiFeedbackSound("whoosh", () => false);
    expect(audio.started).toBe(0);
  });

  it("resumes a suspended audio context before playing", async () => {
    let created: SuspendedAudioContext | null = null;
    const resumeSpy = vi.fn();
    class SuspendedAudioContext extends FakeAudioContext {
      constructor() {
        super();
        created = this;
      }
      override resume() {
        resumeSpy();
        this.state = "running";
        return Promise.resolve();
      }
    }
    vi.stubGlobal("AudioContext", SuspendedAudioContext);
    const notifications = await import("./threadNotifications");
    notifications.unlockNotificationAudio();
    resumeSpy.mockClear();
    // Simulate browser suspending an idle audio context between alerts.
    if (created) (created as SuspendedAudioContext).state = "suspended";
    await notifications.playNotificationSound("completion", () => true);
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    expect(audio.started).toBe(1);
  });

  it("does nothing before a gesture unlocks audio", async () => {
    const { playUiFeedbackSound } = await import("./threadNotifications");
    await playUiFeedbackSound("click", () => true);
    expect(fetch).not.toHaveBeenCalled();
    expect(audio.started).toBe(0);
  });
});
