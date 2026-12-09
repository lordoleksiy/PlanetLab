// Prompt -> Planet. The player types what the world should become; a model returns the next PlanetSpec and
// the world is rebuilt from it. Two ways to reach a model:
//   - the player's own OpenRouter key, called straight from the browser (works on the static build), or
//   - the dev server's /api/planet (server/planetAgent.ts, Anthropic API credentials on the machine).
// Every applied change pushes the previous spec on an undo stack, so "undo" (button, Ctrl+Z, or saying it)
// is instant and needs no model call.
import * as THREE from 'three';
import type { Ctx } from '../core/context';
import { tangentFrame } from '../core/planet';
import { carryGenerators, type PlanetSpec } from '../core/planetSpec';
import { OPENROUTER_MODELS, openRouterPlanet, type OpenRouterModel } from '../prompt/openRouter';
import type { PlanetRequest, PlanetResponse } from '../prompt/planetPrompt';

/**
 * Where the OpenRouter key lives: sessionStorage (gone when the tab closes) unless the player ticks
 * "remember on this device" (localStorage). The model choice is always remembered.
 */
const KEY_ITEM = 'tp.openrouter.key';
const MODEL_ITEM = 'tp.openrouter.model';
export const settings = {
  get key(): string {
    return sessionStorage.getItem(KEY_ITEM) ?? localStorage.getItem(KEY_ITEM) ?? '';
  },
  get remembered(): boolean {
    return !!localStorage.getItem(KEY_ITEM);
  },
  setKey(key: string, remember: boolean) {
    sessionStorage.removeItem(KEY_ITEM);
    localStorage.removeItem(KEY_ITEM);
    if (key) (remember ? localStorage : sessionStorage).setItem(KEY_ITEM, key);
  },
  get model(): OpenRouterModel {
    const m = localStorage.getItem(MODEL_ITEM);
    return (OPENROUTER_MODELS.find((x) => x.id === m)?.id ?? OPENROUTER_MODELS[0].id) as OpenRouterModel;
  },
  set model(m: OpenRouterModel) {
    localStorage.setItem(MODEL_ITEM, m);
  },
};

/** Ask whichever model is configured: the player's OpenRouter key if set, else the dev server. */
async function askModel(req: PlanetRequest): Promise<PlanetResponse> {
  const key = settings.key;
  if (key) return openRouterPlanet(key, settings.model, req);
  let res: Response;
  try {
    res = await fetch('./api/planet', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req) });
  } catch {
    throw new Error('No connection. Add an OpenRouter key (Key button) or run `pnpm dev`.');
  }
  if (res.status === 404 || res.status === 405) throw new Error('Add your OpenRouter key first (Key button).');
  const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as PlanetResponse;
}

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

  /** Where the crosshair points, captured by aim() when the prompt box opens; sent with the next prompt. */
  private aimed: NonNullable<PlanetRequest['player']> | undefined;
  private marker: THREE.Mesh | undefined;

  /**
   * Cast a ray from the screen centre (the crosshair) onto the planet: the ground, or the sea surface.
   * Returns the hit point and its distance, or nothing when the crosshair is on the sky.
   */
  private cast(): { point: THREE.Vector3; dist: number } | undefined {
    const cam = this.ctx.camera;
    const planet = this.ctx.planet;
    const R = planet.radius;
    const o = cam.position;
    const d = cam.getWorldDirection(new THREE.Vector3());
    // clearance of a point above the ground (or the sea, whichever is higher)
    const p = new THREE.Vector3();
    const above = (t: number) => {
      p.copy(o).addScaledVector(d, t);
      const l = p.length();
      return l - R - Math.max(0, planet.heightAtXYZ(p.x / l, p.y / l, p.z / l));
    };
    // start where the ray enters a shell that holds every mountain, end where it leaves the planet
    const top = R + 40;
    const b = o.dot(d);
    const disc = b * b - (o.lengthSq() - top * top);
    if (disc < 0) return undefined;
    let t = Math.max(0, -b - Math.sqrt(disc));
    const tEnd = -b + Math.sqrt(disc);
    let prev = t;
    let h = above(t);
    while (t < tEnd) {
      if (h <= 0) {
        // bisect between the last clear sample and this one
        let lo = prev;
        let hi = t;
        for (let i = 0; i < 18; i++) {
          const m = (lo + hi) / 2;
          if (above(m) > 0) lo = m;
          else hi = m;
        }
        p.copy(o).addScaledVector(d, hi);
        return { point: p.clone(), dist: hi };
      }
      prev = t;
      t += Math.min(6, Math.max(0.15, h * 0.4));
      h = above(t);
    }
    return undefined;
  }

  /**
   * Capture what the player is aiming at, for the next prompt, and mark it on the ground.
   * Off the ground and aiming at the sky: no player context at all.
   */
  aim(): { dist: number } | undefined {
    const cam = this.ctx.camera;
    const R = this.ctx.planet.radius;
    const dir = cam.position.clone().normalize();
    const hit = this.cast();
    let target: THREE.Vector3;
    let dist: number | undefined;
    if (hit) {
      target = hit.point.clone().normalize();
      dist = hit.dist;
    } else {
      if (cam.position.length() > R + 40) {
        this.aimed = undefined;
        this.mark(undefined);
        return undefined;
      }
      // sky: fall back to ~25 m ahead along the ground
      const fwd = cam.getWorldDirection(new THREE.Vector3());
      fwd.addScaledVector(dir, -fwd.dot(dir));
      if (fwd.lengthSq() < 1e-6) fwd.copy(tangentFrame(dir).north);
      fwd.normalize();
      target = dir.clone().applyAxisAngle(new THREE.Vector3().crossVectors(dir, fwd).normalize(), 25 / R);
    }
    const v = (x: THREE.Vector3) => x.toArray().map((n) => +n.toFixed(5)) as [number, number, number];
    this.aimed = { dir: v(dir), target: v(target), targetDist: dist };
    this.mark(hit ? target : undefined);
    return hit ? { dist: hit.dist } : undefined;
  }

  /** Show (or hide) the ring on the ground at the aimed point. */
  mark(dir: THREE.Vector3 | undefined) {
    if (!dir) {
      if (this.marker) this.marker.visible = false;
      return;
    }
    if (!this.marker) {
      const mat = new THREE.MeshBasicMaterial({ color: 0xffcf8a, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false, side: THREE.DoubleSide, fog: false });
      this.marker = new THREE.Mesh(new THREE.RingGeometry(1.1, 1.5, 48).rotateX(-Math.PI / 2), mat);
      this.marker.renderOrder = 999;
      this.marker.frustumCulled = false;
    }
    if (this.marker.parent !== this.ctx.scene) this.ctx.scene.add(this.marker);
    const planet = this.ctx.planet;
    const R = planet.radius;
    const n = dir.clone().normalize();
    this.marker.position.copy(n).multiplyScalar(R + Math.max(0, planet.heightAt(n)) + 0.25);
    this.marker.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), n);
    // keep it readable from afar
    const d = this.marker.position.distanceTo(this.ctx.camera.position);
    this.marker.scale.setScalar(Math.max(1, d / 25));
    this.marker.visible = true;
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
    const who = settings.key ? OPENROUTER_MODELS.find((m) => m.id === settings.model)!.label : 'Claude';
    status(`${who} is thinking…`, 'busy');
    try {
      const out = await askModel({ prompt, spec: this.ctx.planet.spec, history: this.history, player: this.aimed });
      const thinkS = (performance.now() - t0) / 1000;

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
      // the model never sees generators: keep the planet's own (docs/implementation-plan.md, section 5)
      await this.setPlanet(carryGenerators(before, out.spec));
      this.undoStack.push(before);
      this.history.push({ prompt, summary: out.summary });
      status(out.summary, 'ok');
      return { action: 'apply', summary: out.summary, thinkS, buildS: (performance.now() - t1) / 1000 };
    } catch (e) {
      status(String((e as Error).message ?? e), 'error');
      throw e;
    } finally {
      this.busy = false;
      this.mark(undefined);
      this.onChange();
    }
  }
}

const CSS = /* css */ `
.tp-pp, .tp-pp-open, .tp-pp-toast { font: 14px/1.4 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif; color: #fbf5ea;
  background: rgba(18, 22, 38, 0.58); border: 1px solid rgba(255,255,255,0.13);
  backdrop-filter: blur(14px) saturate(150%); -webkit-backdrop-filter: blur(14px) saturate(150%);
  box-shadow: 0 10px 34px rgba(4,6,16,0.28); pointer-events: auto; z-index: 50; position: fixed; left: 18px; bottom: 18px; }
.tp-pp { width: min(440px, calc(100vw - 36px)); border-radius: 14px; padding: 10px;
  transition: opacity .18s, transform .18s; }
.tp-pp[hidden], .tp-pp-toast[hidden], .tp-pp-open[hidden] { display: none; }
.tp-pp-open { display: flex; align-items: center; gap: 8px; border-radius: 999px; padding: 8px 14px 8px 10px; cursor: pointer;
  font-weight: 600; font-size: 13px; }
.tp-pp-open:hover { border-color: #ffcf8a; }
.tp-pp-open .tp-pp-spark { display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%;
  background: linear-gradient(180deg, #ffcf8a, #ff9f6e); color: #2a1a10; font-size: 13px; }
.tp-pp-open kbd { font: 600 11px/1 inherit; font-family: inherit; padding: 3px 6px; border-radius: 5px;
  background: rgba(255,255,255,0.12); color: rgba(251,245,234,0.7); }
.tp-pp-toast { bottom: 64px; max-width: min(420px, calc(100vw - 36px)); border-radius: 12px; padding: 8px 12px;
  display: flex; align-items: center; gap: 10px; font-size: 13px; transition: opacity .3s; }
.tp-pp-toast.tp-fade { opacity: 0; }
.tp-pp-toast button { height: 26px; flex: none; }
.tp-pp-row { display: flex; gap: 6px; }
.tp-pp input { flex: 1; min-width: 0; font: inherit; color: inherit; background: rgba(255,255,255,0.08);
  border: 1px solid rgba(255,255,255,0.16); border-radius: 9px; padding: 8px 10px; outline: none; }
.tp-pp input[type="checkbox"] { flex: none; padding: 0; }
.tp-pp input:focus { border-color: #ffcf8a; }
.tp-pp input::placeholder { color: rgba(251,245,234,0.5); }
.tp-pp button, .tp-pp-toast button { font: 600 13px/1 inherit; font-family: inherit; color: #fbf5ea; background: rgba(255,255,255,0.12);
  border: 1px solid rgba(255,255,255,0.18); border-radius: 9px; padding: 0 12px; cursor: pointer; }
.tp-pp button:disabled, .tp-pp-toast button:disabled { opacity: 0.4; cursor: default; }
.tp-pp-go { background: linear-gradient(180deg, #ffcf8a, #ff9f6e) !important; color: #2a1a10 !important; border: none !important; }
.tp-pp-close { padding: 0 9px !important; }
.tp-pp-status { margin-top: 7px; min-height: 1.4em; color: rgba(251,245,234,0.78); font-size: 13px; }
[data-kind="busy"] > .tp-pp-msg::before, .tp-pp-status[data-kind="busy"]::before { content: ""; display: inline-block; width: 9px; height: 9px;
  margin-right: 7px; border-radius: 50%; border: 2px solid #ffcf8a; border-right-color: transparent; animation: tp-pp-spin 0.8s linear infinite; }
[data-kind="error"] > .tp-pp-msg, .tp-pp-status[data-kind="error"] { color: #ff9f8a; }
.tp-pp-hint { margin-top: 4px; color: rgba(251,245,234,0.5); font-size: 12px; }
@keyframes tp-pp-spin { to { transform: rotate(360deg); } }
.tp-pp-set { margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.12); }
.tp-pp-set[hidden] { display: none; }
.tp-pp select { font: inherit; color: inherit; background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.16);
  border-radius: 9px; padding: 0 8px; }
.tp-pp select option { color: #111; }
.tp-pp-row2 { margin-top: 6px; align-items: center; }
.tp-pp-row2 label { flex: 1; font-size: 12px; color: rgba(251,245,234,0.78); display: flex; align-items: center; gap: 6px; }
.tp-pp-row2 button { height: 28px; }
.tp-pp-note { margin-top: 6px; font-size: 11.5px; color: rgba(251,245,234,0.5); }
`;

/**
 * The on-screen UI (play mode only): a "Reshape" button in the corner. It (or Enter in the game) opens
 * the prompt box, aimed at the spot under the crosshair, without pausing the game; sending closes it again, and progress and the result show in a small toast above the
 * button, with Undo on it after a change. Esc or ✕ closes the box.
 */
export interface PanelHooks {
  /** The box opened / closed: free the mouse without pausing, then take it back. */
  chat?(on: boolean): void;
}

export function mountPromptPanel(logic: PromptPlanet, hooks: PanelHooks = {}): void {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  const opener = document.createElement('button');
  opener.type = 'button';
  opener.className = 'tp-pp-open';
  opener.title = 'Describe a change to the world (Enter)';
  opener.innerHTML = `<span class="tp-pp-spark">✦</span>Reshape the world<kbd>Enter</kbd>`;

  const toast = document.createElement('div');
  toast.className = 'tp-pp-toast';
  toast.hidden = true;
  toast.setAttribute('role', 'status');
  toast.innerHTML = `<span class="tp-pp-msg"></span><button class="tp-pp-tundo" type="button" hidden>Undo</button>`;
  const toastMsg = toast.querySelector<HTMLSpanElement>('.tp-pp-msg')!;
  const toastUndo = toast.querySelector<HTMLButtonElement>('.tp-pp-tundo')!;

  const root = document.createElement('div');
  root.className = 'tp-pp';
  root.hidden = true;
  root.innerHTML = `
    <div class="tp-pp-row">
      <input class="tp-pp-text" type="text" maxlength="500" placeholder="Describe a change: “a snowy mountain right here”" />
      <button class="tp-pp-go" type="button">Go</button>
      <button class="tp-pp-undo" type="button" title="Undo the last change (Ctrl+Z)">Undo</button>
      <button class="tp-pp-keybtn" type="button" title="OpenRouter key and model">Key</button>
      <button class="tp-pp-close" type="button" title="Close (Esc)" aria-label="Close">✕</button>
    </div>
    <div class="tp-pp-set" hidden>
      <div class="tp-pp-row">
        <input class="tp-pp-key" type="password" autocomplete="off" spellcheck="false" placeholder="OpenRouter key (sk-or-…)" />
        <select class="tp-pp-model"></select>
      </div>
      <div class="tp-pp-row tp-pp-row2">
        <label><input class="tp-pp-remember" type="checkbox" /> remember on this device</label>
        <button class="tp-pp-save" type="button">Save</button>
        <button class="tp-pp-forget" type="button">Forget key</button>
      </div>
      <div class="tp-pp-note">The key stays in this browser and is sent only to openrouter.ai. Ask for your own key with a spending limit.</div>
    </div>
    <div class="tp-pp-status"></div>
    <div class="tp-pp-hint">Enter: send · Esc: close</div>`;
  document.body.append(opener, toast, root);

  const input = root.querySelector<HTMLInputElement>('.tp-pp-text')!;
  const go = root.querySelector<HTMLButtonElement>('.tp-pp-go')!;
  const undo = root.querySelector<HTMLButtonElement>('.tp-pp-undo')!;
  const statusEl = root.querySelector<HTMLDivElement>('.tp-pp-status')!;
  const keyBtn = root.querySelector<HTMLButtonElement>('.tp-pp-keybtn')!;
  const setBox = root.querySelector<HTMLDivElement>('.tp-pp-set')!;
  const keyIn = root.querySelector<HTMLInputElement>('.tp-pp-key')!;
  const modelSel = root.querySelector<HTMLSelectElement>('.tp-pp-model')!;
  const remember = root.querySelector<HTMLInputElement>('.tp-pp-remember')!;
  for (const m of OPENROUTER_MODELS) modelSel.add(new Option(m.label, m.id));

  const describe = () =>
    settings.key ? `Using your OpenRouter key · ${OPENROUTER_MODELS.find((m) => m.id === settings.model)!.label}` : 'No OpenRouter key yet: press Key to add one.';

  // the toast: always shows the latest status while the box is closed; fades out unless busy
  let fadeTimer = 0;
  let hideTimer = 0;
  const showToast = (text: string, kind: string, withUndo: boolean) => {
    clearTimeout(fadeTimer);
    clearTimeout(hideTimer);
    toastMsg.textContent = text;
    toast.dataset.kind = kind;
    toastUndo.hidden = !withUndo;
    toast.classList.remove('tp-fade');
    toast.hidden = !root.hidden;
    if (kind !== 'busy') {
      fadeTimer = window.setTimeout(() => toast.classList.add('tp-fade'), kind === 'error' ? 12000 : 8000);
      hideTimer = window.setTimeout(() => (toast.hidden = true), kind === 'error' ? 12400 : 8400);
    }
  };
  const hideToast = () => {
    clearTimeout(fadeTimer);
    clearTimeout(hideTimer);
    toast.hidden = true;
  };
  const status: Status = (text, kind = 'ok') => {
    statusEl.textContent = text;
    statusEl.dataset.kind = kind;
  };
  /** A status from a prompt or undo: into the box and the toast (Undo on the toast after a change). */
  const flow = (withUndo: boolean): Status => (text, kind = 'ok') => {
    status(text, kind);
    showToast(text, kind, withUndo && kind === 'ok' && logic.canUndo);
  };

  const aimNote = root.querySelector<HTMLDivElement>('.tp-pp-hint')!;
  const open = () => {
    if (hooks.chat) hooks.chat(true);
    else if (document.pointerLockElement) document.exitPointerLock();
    hideToast();
    root.hidden = false;
    opener.hidden = true;
    if (!logic.busy) {
      // "here" is wherever the crosshair points right now (ringed on the ground)
      const hit = logic.aim();
      aimNote.textContent = `${hit ? `Here = the ringed spot, ${Math.round(hit.dist)} m away` : 'Aim the crosshair at the ground to pick a spot'} · Enter: send · Esc: close`;
      if (statusEl.dataset.kind !== 'error') status(describe(), 'ok');
    }
    input.focus();
  };
  const close = () => {
    root.hidden = true;
    opener.hidden = false;
    setBox.hidden = true;
    (document.activeElement as HTMLElement | null)?.blur?.();
    if (logic.busy) showToast(statusEl.textContent ?? '', 'busy', false);
    else logic.mark(undefined);
    hooks.chat?.(false);
  };

  const showSettings = (on: boolean) => {
    setBox.hidden = !on;
    if (on) {
      keyIn.value = settings.key;
      modelSel.value = settings.model;
      remember.checked = settings.remembered;
      keyIn.focus();
    }
  };
  const save = () => {
    const k = keyIn.value.trim();
    if (k && !k.startsWith('sk-or-')) return status('That does not look like an OpenRouter key (sk-or-…).', 'error');
    settings.setKey(k, remember.checked);
    settings.model = modelSel.value as OpenRouterModel;
    showSettings(false);
    status(describe(), 'ok');
    input.focus();
  };
  keyBtn.addEventListener('click', () => showSettings(!!setBox.hidden));
  modelSel.addEventListener('change', () => {
    settings.model = modelSel.value as OpenRouterModel;
    status(describe(), 'ok');
  });
  root.querySelector('.tp-pp-save')!.addEventListener('click', save);
  root.querySelector('.tp-pp-forget')!.addEventListener('click', () => {
    settings.setKey('', false);
    keyIn.value = '';
    status(describe(), 'ok');
  });
  for (const el of [keyIn, modelSel, remember]) {
    el.addEventListener('keydown', (e: Event) => {
      e.stopPropagation();
      const k = (e as KeyboardEvent).key;
      if (k === 'Escape') showSettings(false);
      else if (k === 'Enter' && el === keyIn) save();
    });
    el.addEventListener('keyup', (e) => e.stopPropagation());
  }

  const sync = () => {
    input.disabled = go.disabled = logic.busy;
    undo.disabled = toastUndo.disabled = logic.busy || !logic.canUndo;
  };
  logic.onChange = sync;
  sync();
  status(describe(), 'ok');

  const doUndo = () => {
    void logic.undo(flow(false)).catch(() => {});
  };
  const send = () => {
    const text = input.value.trim();
    if (!text || logic.busy) return;
    input.value = '';
    // no key and no dev server would only fail: keep the box open so the error is next to the Key button
    close();
    logic.submit(text, flow(true)).catch(() => {
      if (!settings.key) open();
    });
  };
  opener.addEventListener('click', open);
  root.querySelector('.tp-pp-close')!.addEventListener('click', close);
  go.addEventListener('click', send);
  undo.addEventListener('click', doUndo);
  toastUndo.addEventListener('click', doUndo);
  toastMsg.addEventListener('click', open);
  // keep the game's keys (F, M, WASD, Space) out of the text box
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') send();
    else if (e.key === 'Escape') close();
    else if (e.key === 'z' && (e.ctrlKey || e.metaKey) && !input.value) {
      e.preventDefault();
      doUndo();
    }
  });
  input.addEventListener('keyup', (e) => e.stopPropagation());
  // Enter from the game opens the box (the mouse is freed, the game keeps running); Esc closes it
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && root.hidden) {
      e.preventDefault();
      open();
    } else if (e.key === 'Escape' && !root.hidden) close();
  });
}
