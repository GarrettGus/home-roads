import { AudioCueSettings, WorkoutStep } from './types';
import { getPowerZone } from './engine/zones';
import { getEffectiveStepTargetWatts } from './engine/workoutSteps';

export const DEFAULT_AUDIO_SETTINGS: AudioCueSettings = {
  muted: false,
  volume: 0.65,
  voiceEnabled: true,
  outOfZoneNudge: false,
};

export type TransitionDirection = 'up' | 'down' | 'steady' | 'complete';
export type NudgeDirection = 'low' | 'high';

export interface AudioCueSink {
  playCountdownTick(secondsLeft: 3 | 2 | 1): void;
  playTransitionChime(direction: TransitionDirection): void;
  playOutOfZoneNudge(direction: NudgeDirection): void;
  announce(text: string): void;
}

export interface AudioTickState {
  elapsedSec: number;
  paused: boolean;
  powerW: number;
  ftpW: number;
  /** Active structured workout step, or null during Free Ride / after workout ends. */
  step: WorkoutStep | null;
  stepIndex: number;
  stepRemainingSec: number;
  /** Total remaining seconds for a structured workout or timed free ride (null if open). */
  targetRemainingSec: number | null;
  /** True when the workout or timed free ride has just reached 0 remaining. */
  targetFinished: boolean;
  /** True for structured workouts, false for timed Free Rides. */
  isStructuredWorkout?: boolean;
  /** Optional live workout intensity bias percentage (70..130, default 100). */
  biasPct?: number;
}

type WebAudioContextCtor = new () => AudioContext;

function getAudioContextCtor(): WebAudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    AudioContext?: WebAudioContextCtor;
    webkitAudioContext?: WebAudioContextCtor;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/**
 * Formats a concise, natural spoken announcement for a structured workout step.
 */
export function formatStepAnnouncement(
  step: WorkoutStep,
  ftpW: number,
  biasPct = 100,
  classTransitionTitle?: string
): string {
  const targetW = getEffectiveStepTargetWatts(step, ftpW, biasPct);
  const zone = getPowerZone(targetW, ftpW);
  const mins = Math.floor(step.durationSec / 60);
  const secs = step.durationSec % 60;
  let durText = '';
  if (mins > 0 && secs === 0) {
    durText = mins === 1 ? '1 minute' : `${mins} minutes`;
  } else if (mins > 0) {
    durText = `${mins} minutes ${secs} seconds`;
  } else {
    durText = `${secs} seconds`;
  }
  const cadPart = step.cadenceTarget ? `, cadence ${step.cadenceTarget}` : '';
  const classPrefix = classTransitionTitle ? `Starting ${classTransitionTitle}. ` : '';
  return `${classPrefix}${step.label}. Target ${targetW} watts, Zone ${zone.zone}${cadPart}, for ${durText}.`;
}

/**
 * Zero-asset offline Web Audio API synthesizer + optional Web Speech announcer.
 * Safely degrades to no-op in environments without Web Audio or SpeechSynthesis.
 */
export class OfflineAudioEngine implements AudioCueSink {
  private ctx: AudioContext | null = null;
  private settings: AudioCueSettings;

  constructor(settings?: Partial<AudioCueSettings>) {
    this.settings = {
      ...DEFAULT_AUDIO_SETTINGS,
      ...(settings || {}),
    };
  }

  public getSettings(): AudioCueSettings {
    return { ...this.settings };
  }

  public updateSettings(patch: Partial<AudioCueSettings>): AudioCueSettings {
    this.settings = {
      ...this.settings,
      ...patch,
      volume: Math.max(0, Math.min(1, patch.volume ?? this.settings.volume)),
    };
    if (this.settings.muted || !this.settings.voiceEnabled) {
      this.cancelSpeech();
    }
    return this.getSettings();
  }

  /**
   * Call inside a user gesture (e.g. Start Ride or HUD audio button click) so
   * browsers allow Web Audio playback without autoplay blocks.
   */
  public unlock(): void {
    const Ctor = getAudioContextCtor();
    if (!Ctor) return;
    try {
      if (!this.ctx) {
        this.ctx = new Ctor();
      }
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {});
      }
    } catch {
      // Ignore audio hardware initialization failures
    }
  }

  public isSpeechSupported(): boolean {
    return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
  }

  public cancelSpeech(): void {
    try {
      if (this.isSpeechSupported()) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // Ignore speech synthesis errors
    }
  }

  private ensureRunningContext(): AudioContext | null {
    if (this.settings.muted || this.settings.volume <= 0.001) return null;
    if (!this.ctx) {
      this.unlock();
    }
    if (!this.ctx) return null;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private scheduleTone(
    freqHz: number,
    startOffsetSec: number,
    durationSec: number,
    gainScale: number,
    type: OscillatorType = 'triangle'
  ): void {
    const ctx = this.ensureRunningContext();
    if (!ctx) return;
    try {
      const now = ctx.currentTime + Math.max(0, startOffsetSec);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const peak = Math.max(0.001, Math.min(0.45, this.settings.volume * gainScale));

      osc.type = type;
      osc.frequency.setValueAtTime(freqHz, now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(peak, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now);
      osc.stop(now + durationSec + 0.02);
    } catch {
      // Never let Web Audio failures interrupt the ride loop
    }
  }

  public playCountdownTick(secondsLeft: 3 | 2 | 1): void {
    const freq = secondsLeft === 1 ? 783.99 : 659.25; // G5 on "1", E5 on "3" & "2"
    this.scheduleTone(freq, 0, 0.11, 0.34, 'triangle');
  }

  public playTransitionChime(direction: TransitionDirection): void {
    if (direction === 'up') {
      this.scheduleTone(523.25, 0, 0.14, 0.36, 'triangle'); // C5
      this.scheduleTone(659.25, 0.09, 0.14, 0.38, 'triangle'); // E5
      this.scheduleTone(783.99, 0.18, 0.28, 0.42, 'sine'); // G5
    } else if (direction === 'down') {
      this.scheduleTone(659.25, 0, 0.16, 0.34, 'sine'); // E5
      this.scheduleTone(493.88, 0.12, 0.28, 0.34, 'sine'); // B4
    } else if (direction === 'complete') {
      this.scheduleTone(523.25, 0, 0.14, 0.36, 'triangle'); // C5
      this.scheduleTone(659.25, 0.11, 0.14, 0.38, 'triangle'); // E5
      this.scheduleTone(783.99, 0.22, 0.16, 0.40, 'triangle'); // G5
      this.scheduleTone(1046.5, 0.34, 0.38, 0.42, 'sine'); // C6
    } else {
      this.scheduleTone(587.33, 0, 0.13, 0.34, 'triangle'); // D5
      this.scheduleTone(739.99, 0.11, 0.22, 0.36, 'sine'); // F#5
    }
  }

  public playOutOfZoneNudge(direction: NudgeDirection): void {
    if (direction === 'low') {
      // Gentle rising two-note reminder to add resistance/effort
      this.scheduleTone(329.63, 0, 0.12, 0.18, 'sine'); // E4
      this.scheduleTone(392.0, 0.11, 0.16, 0.2, 'sine'); // G4
    } else {
      // Gentle falling reminder to ease off slightly
      this.scheduleTone(523.25, 0, 0.12, 0.18, 'sine'); // C5
      this.scheduleTone(440.0, 0.11, 0.16, 0.2, 'sine'); // A4
    }
  }

  public announce(text: string): void {
    if (this.settings.muted || !this.settings.voiceEnabled || this.settings.volume <= 0.001) {
      return;
    }
    if (!this.isSpeechSupported()) return;
    try {
      window.speechSynthesis.cancel();
      const utt = new SpeechSynthesisUtterance(text);
      utt.volume = Math.max(0.1, Math.min(1, this.settings.volume));
      utt.rate = 1.03;
      utt.pitch = 1.0;
      window.speechSynthesis.speak(utt);
    } catch {
      // Speech synthesis is optional and best-effort
    }
  }
}

/**
 * Pure state machine deciding when to fire 3-2-1 countdown ticks, interval
 * transitions, voice step announcements, completion fanfare, and subtle
 * out-of-zone nudges. Decoupled from Web Audio so it is deterministic and testable.
 */
export class AudioCueTracker {
  private lastStepIndex = -1;
  private lastStepTargetPct: number | null = null;
  private lastClassTitle: string | null = null;
  private lastStepEnteredElapsed = 0;
  private lastCountdownKey: string | null = null;
  private completionAnnounced = false;
  private hadStructuredStep = false;
  private outOfZoneSinceSec: number | null = null;
  private lastNudgeElapsedSec = -999;

  private readonly stepGraceSec = 10;
  private readonly outOfZoneTriggerSec = 8;
  private readonly nudgeCooldownSec = 20;

  public reset(): void {
    this.lastStepIndex = -1;
    this.lastStepTargetPct = null;
    this.lastClassTitle = null;
    this.lastStepEnteredElapsed = 0;
    this.lastCountdownKey = null;
    this.completionAnnounced = false;
    this.hadStructuredStep = false;
    this.outOfZoneSinceSec = null;
    this.lastNudgeElapsedSec = -999;
  }

  /**
   * Call when the rider manually skips or restarts a step so countdown cues and
   * completion state stay cleanly aligned with the new step position.
   */
  public notifyStepJump(restartedSameStep = false): void {
    this.lastCountdownKey = null;
    this.outOfZoneSinceSec = null;
    this.completionAnnounced = false;
    if (restartedSameStep) {
      this.lastStepIndex = -1;
    }
  }

  public tick(
    state: AudioTickState,
    settings: AudioCueSettings,
    sink: AudioCueSink
  ): void {
    if (state.paused) return;

    // 1. Structured workout / timed ride completion
    if (state.targetFinished && !this.completionAnnounced) {
      this.completionAnnounced = true;
      this.lastStepIndex = -1;
      const isWorkout = state.isStructuredWorkout ?? this.hadStructuredStep;
      if (!settings.muted) {
        sink.playTransitionChime('complete');
        if (settings.voiceEnabled) {
          sink.announce(isWorkout ? 'Workout complete. Great ride.' : 'Ride complete. Great ride.');
        }
      }
      return;
    }

    // 2. Structured workout step transition & announcement
    if (state.step) {
      this.hadStructuredStep = true;
      const biasPct = state.biasPct ?? 100;
      const effTargetPct = state.step.targetFtpPct * (biasPct / 100);
      if (state.stepIndex !== this.lastStepIndex) {
        const isFirst = this.lastStepIndex === -1;
        let dir: TransitionDirection = 'steady';
        if (!isFirst && this.lastStepTargetPct != null) {
          if (effTargetPct > this.lastStepTargetPct + 0.03) dir = 'up';
          else if (effTargetPct < this.lastStepTargetPct - 0.03) dir = 'down';
        }
        const classTransitionTitle =
          !isFirst &&
          state.step.classTitle &&
          state.step.classTitle !== this.lastClassTitle
            ? state.step.classTitle
            : undefined;
        this.lastStepIndex = state.stepIndex;
        this.lastStepTargetPct = effTargetPct;
        this.lastClassTitle = state.step.classTitle ?? null;
        this.lastStepEnteredElapsed = state.elapsedSec;
        this.lastCountdownKey = null;
        this.outOfZoneSinceSec = null;

        if (!settings.muted) {
          sink.playTransitionChime(dir);
          if (settings.voiceEnabled) {
            sink.announce(formatStepAnnouncement(state.step, state.ftpW, biasPct, classTransitionTitle));
          }
        }
      }

      // 3. 3-2-1 countdown before step ends
      const rem = Math.ceil(state.stepRemainingSec);
      if (rem >= 1 && rem <= 3) {
        const key = `step:${state.stepIndex}:${rem}`;
        if (key !== this.lastCountdownKey) {
          this.lastCountdownKey = key;
          if (!settings.muted) {
            sink.playCountdownTick(rem as 3 | 2 | 1);
          }
        }
      }

      // 4. Optional subtle out-of-zone nudge
      if (settings.outOfZoneNudge && !settings.muted) {
        const targetW = getEffectiveStepTargetWatts(state.step, state.ftpW, biasPct);
        const lowW = Math.round(targetW * 0.90);
        const highW = Math.round(targetW * 1.10);
        const inGrace = state.elapsedSec - this.lastStepEnteredElapsed < this.stepGraceSec;
        const dir: NudgeDirection | null =
          state.powerW < lowW ? 'low' : state.powerW > highW ? 'high' : null;

        if (inGrace || dir === null) {
          this.outOfZoneSinceSec = null;
        } else {
          if (this.outOfZoneSinceSec === null) {
            this.outOfZoneSinceSec = state.elapsedSec;
          }
          const sustained = state.elapsedSec - this.outOfZoneSinceSec >= this.outOfZoneTriggerSec;
          const cooledDown = state.elapsedSec - this.lastNudgeElapsedSec >= this.nudgeCooldownSec;
          if (sustained && cooledDown) {
            this.lastNudgeElapsedSec = state.elapsedSec;
            this.outOfZoneSinceSec = state.elapsedSec;
            sink.playOutOfZoneNudge(dir);
          }
        }
      } else {
        this.outOfZoneSinceSec = null;
      }
      return;
    }

    // 5. Timed free ride 3-2-1 countdown (when no structured workout step is active)
    if (state.targetRemainingSec != null && state.targetRemainingSec > 0) {
      const rem = Math.ceil(state.targetRemainingSec);
      if (rem >= 1 && rem <= 3) {
        const key = `timer:${rem}`;
        if (key !== this.lastCountdownKey) {
          this.lastCountdownKey = key;
          if (!settings.muted) {
            sink.playCountdownTick(rem as 3 | 2 | 1);
          }
        }
      }
    }
  }
}
