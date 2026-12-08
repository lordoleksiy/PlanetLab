// Prompt -> Planet. The player types what the world should become; the dev server asks Claude for the next
// PlanetSpec (server/planetAgent.ts) and the world is rebuilt from it. Every applied change pushes the
// previous spec on an undo stack, so "undo" (button, Ctrl+Z, or saying it) is instant and needs no model call.
import * as THREE from 'three';
import type { Ctx } from '../core/context';
import { tangentFrame } from '../core/planet';
import type { PlanetSpec } from '../core/planetSpec';

export interface PromptResult {
  action: 'apply' | 'undo' | 'none';
  summary: string;
  /** Seconds spent waiting for Claude and rebuilding the world. */
  thinkS: number;
  buildS: number;
}

type Status = (text: string, kind?: 'busy' | 'ok' | 'error') => void;

/** The logic, without any DOM: usable from tools via window.__tp.prompt(). */
export class PromptPlanet {
  private undoStack: PlanetSpec[] = [];
  private history: { prompt: string; summary: string }[] = [];
  busy = false;
  onChange: () => void = () => {};

  constructor(
    private ctx: Ctx,
    private setPlanet: (spec: PlanetSpec) => Promise<void>,
  ) {}

  get canUndo() {
    return this.undoStack.length > 0;
  }
  get log() {
    return this.history.slice();
  }

  /** The player's position and the point ~25 m ahead, or nothing when the camera is far off the ground. */
  private player() {
    const cam = this.ctx.camera;
    const R = this.ctx.planet.radius;
    if (cam.position.length() > R + 40) return undefined;
    const dir = cam.position.clone().normalize();
    const fwd = cam.getWorldDirection(new THREE.Vector3());
    fwd.addScaledVector(dir, -fwd.dot(dir));
    if (fwd.lengthSq() < 1e-6) fwd.copy(tangentFrame(dir).north);
    fwd.normalize();
    const ahead = dir.clone().applyAxisAngle(new THREE.Vector3().crossVectors(dir, fwd).normalize(), 25 / R);
    return { dir: dir.toArray() as [number, number, number], ahead: ahead.toArray() as [number, number, number] };
  }

  async undo(status: Status = () => {}): Promise<PromptResult> {
    const prev = this.undoStack.pop();
    if (!prev) {
      status('Nothing to undo yet.', 'error');
      return { action: 'none', summary: 'Nothing to undo yet.', thinkS: 0, buildS: 0 };
    }
    this.busy = true;
    this.onChange();
    status('Turning the world back…', 'busy');
    const t0 = performance.now();
    try {
      await this.setPlanet(prev);
    } finally {
      this.busy = false;
    }
    const summary = 'Undid the last change.';
    this.history.push({ prompt: '(undo)', summary });
    this.onChange();
    status(summary, 'ok');
    return { action: 'undo', summary, thinkS: 0, buildS: (performance.now() - t0) / 1000 };
  }

  async submit(prompt: string, status: Status = () => {}): Promise<PromptResult> {
    if (this.busy) throw new Error('busy');
    this.busy = true;
    this.onChange();
    const t0 = performance.now();
    status('Claude is thinking…', 'busy');
    try {
      let res: Response;
      try {
        res = await fetch('./api/planet', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt, spec: this.ctx.planet.spec, history: this.history, player: this.player() }),
        });
      } catch {
        throw new Error('No connection to the dev server.');
      }
      if (res.status === 404) throw new Error('Prompt → Planet needs the dev server: run `pnpm dev`.');
      const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      const thinkS = (performance.now() - t0) / 1000;
      const out = body as { action: PromptResult['action']; summary: string; spec: PlanetSpec | null };

      if (out.action === 'undo') {
        this.busy = false;
        const r = await this.undo(status);
        return { ...r, thinkS };
      }
      if (out.action === 'none' || !out.spec) {
        this.history.push({ prompt, summary: out.summary });
        status(out.summary, 'ok');
        return { action: 'none', summary: out.summary, thinkS, buildS: 0 };
      }
      status(`${out.summary}  ·  reshaping the planet…`, 'busy');
      const before = this.ctx.planet.spec;
      const t1 = performance.now();
      await this.setPlanet(out.spec);
      this.undoStack.push(before);
      this.history.push({ prompt, summary: out.summary });
      status(out.summary, 'ok');
      return { action: 'apply', summary: out.summary, thinkS, buildS: (performance.now() - t1) / 1000 };
    } catch (e) {
      status(String((e as Error).message ?? e), 'error');
      throw e;
    } finally {
      this.busy = false;
      this.onChange();
    }
  }
}

const CSS = /* css */ `
.tp-pp { position: fixed; left: 18px; bottom: 18px; width: min(440px, calc(100vw - 36px)); z-index: 50;
  font: 14px/1.4 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif; color: #fbf5ea;
  background: rgba(18, 22, 38, 0.58); border: 1px solid rgba(255,255,255,0.13); border-radius: 14px;
  backdrop-filter: blur(14px) saturate(150%); -webkit-backdrop-filter: blur(14px) saturate(150%);
  box-shadow: 0 10px 34px rgba(4,6,16,0.28); padding: 10px; pointer-events: auto; }
.tp-pp-row { display: flex; gap: 6px; }
.tp-pp input { flex: 1; min-width: 0; font: inherit; color: inherit; background: rgba(255,255,255,0.08);
  border: 1px solid rgba(255,255,255,0.16); border-radius: 9px; padding: 8px 10px; outline: none; }
.tp-pp input:focus { border-color: #ffcf8a; }
.tp-pp input::placeholder { color: rgba(251,245,234,0.5); }
.tp-pp button { font: 600 13px/1 inherit; font-family: inherit; color: #fbf5ea; background: rgba(255,255,255,0.12);
  border: 1px solid rgba(255,255,255,0.18); border-radius: 9px; padding: 0 12px; cursor: pointer; }
.tp-pp button:disabled { opacity: 0.4; cursor: default; }
.tp-pp-go { background: linear-gradient(180deg, #ffcf8a, #ff9f6e) !important; color: #2a1a10 !important; border: none !important; }
.tp-pp-status { margin-top: 7px; min-height: 1.4em; color: rgba(251,245,234,0.78); font-size: 13px; }
.tp-pp-status[data-kind="busy"]::before { content: ""; display: inline-block; width: 9px; height: 9px; margin-right: 7px;
  border-radius: 50%; border: 2px solid #ffcf8a; border-right-color: transparent; animation: tp-pp-spin 0.8s linear infinite; }
.tp-pp-status[data-kind="error"] { color: #ff9f8a; }
.tp-pp-hint { margin-top: 4px; color: rgba(251,245,234,0.5); font-size: 12px; }
@keyframes tp-pp-spin { to { transform: rotate(360deg); } }
`;

/** The on-screen panel (play mode only). Enter opens it from the game; Enter sends; Esc goes back. */
export function mountPromptPanel(logic: PromptPlanet): void {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);
  const root = document.createElement('div');
  root.className = 'tp-pp';
  root.innerHTML = `
    <div class="tp-pp-row">
      <input type="text" maxlength="500" placeholder="Describe a change: “a snowy mountain right here”" />
      <button class="tp-pp-go" type="button">Go</button>
      <button class="tp-pp-undo" type="button" title="Undo the last change (Ctrl+Z)">Undo</button>
    </div>
    <div class="tp-pp-status"></div>
    <div class="tp-pp-hint">Enter: type a change · Esc: back to the game</div>`;
  document.body.appendChild(root);
  const input = root.querySelector('input')!;
  const go = root.querySelector<HTMLButtonElement>('.tp-pp-go')!;
  const undo = root.querySelector<HTMLButtonElement>('.tp-pp-undo')!;
  const statusEl = root.querySelector<HTMLDivElement>('.tp-pp-status')!;
  const status: Status = (text, kind = 'ok') => {
    statusEl.textContent = text;
    statusEl.dataset.kind = kind;
  };
  const sync = () => {
    input.disabled = go.disabled = logic.busy;
    undo.disabled = logic.busy || !logic.canUndo;
  };
  logic.onChange = sync;
  sync();

  const send = () => {
    const text = input.value.trim();
    if (!text || logic.busy) return;
    input.value = '';
    logic.submit(text, status).catch(() => {}).finally(() => input.focus());
  };
  go.addEventListener('click', send);
  undo.addEventListener('click', () => void logic.undo(status).catch(() => {}));
  // keep the game's keys (F, M, WASD, Space) out of the text box
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') send();
    else if (e.key === 'Escape') input.blur();
    else if (e.key === 'z' && (e.ctrlKey || e.metaKey) && !input.value) {
      e.preventDefault();
      void logic.undo(status).catch(() => {});
    }
  });
  input.addEventListener('keyup', (e) => e.stopPropagation());
  // Enter from the game: release the mouse (the game pauses) and start typing
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || document.activeElement === input) return;
    e.preventDefault();
    if (document.pointerLockElement) document.exitPointerLock();
    input.focus();
  });
}
