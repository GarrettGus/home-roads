/** Seconds of drawing at full rate after a pause or a change, so the eased camera comes to rest first. */
export const IDLE_SETTLE_SEC = 3;
/** Gap between frames once a paused scene has come to rest. */
export const IDLE_FRAME_MS = 500;

/**
 * Decides which display frames of a ride get drawn. Riding draws every one. A paused
 * scene settles at full rate, then drops to a slow tick: each tick moves the water,
 * clouds and snow by one ordinary frame, so nothing hops, and picks up anything that
 * finished loading late.
 */
export class FramePacer {
  /** True while the scene is at rest; its frames say nothing about how fast the device is. */
  public idle = false;
  private restSec = 0;
  private lastDrawMs = -Infinity;

  /** Something visible changed: draw at full rate again, starting with the next frame. */
  public wake(): void {
    this.restSec = 0;
    this.idle = false;
  }

  /** Call once per display frame; dtSec is the scene time that frame would advance. */
  public shouldDraw(nowMs: number, dtSec: number, paused: boolean): boolean {
    if (!paused) this.wake();
    this.idle = paused && this.restSec >= IDLE_SETTLE_SEC;
    if (this.idle && nowMs - this.lastDrawMs < IDLE_FRAME_MS) return false;
    if (paused) this.restSec += dtSec;
    this.lastDrawMs = nowMs;
    return true;
  }
}
