// The only read API for runtime code: the player now, creatures and other entities later
// (docs/implementation-plan.md, sections 3.3 and 4.3, rules R2, R3 and R6). Runtime code reads the planet
// and the generated colliders here and reacts to commits; it never reaches into presenters or generation.
import * as THREE from 'three';
import type { ChangeSet } from './change';
import type { Planet } from './planet';

/** A solid upright cylinder standing on the ground: centre `p` at its base, radius `r`, height `h`. */
export interface Circle {
  p: THREE.Vector3;
  r: number;
  /** top height above its base */
  h: number;
}

export interface Commit {
  change: ChangeSet;
  /** A full rebuild: the edit changed something global (seed, radius, continents, features...). */
  full: boolean;
  /** The planet before the commit (for "is this the same world, edited?"). */
  prevPlanet: Planet;
}

export interface WorldQuery {
  readonly planet: Planet;
  /** Colliders whose circle comes within `radius` of `near` (appended to `out`, which is returned). */
  colliders(near: THREE.Vector3, radius: number, out: Circle[]): Circle[];
  /** Every collider (generated, then dynamic). */
  readonly allColliders: readonly Circle[];
  /** Called once per commit, after the swap, before the next runtime update. Returns an unsubscribe. */
  onCommit(fn: (c: Commit) => void): () => void;
}

/**
 * Colliders by category (R6): the generated set (village, trees) is replaced whole at every commit; a
 * dynamic set, when runtime code adds one, is its own and is never touched by a commit.
 */
export class ColliderRegistry {
  private generated: Circle[] = [];
  private dynamic: Circle[] = [];
  private merged: Circle[] = [];

  setGenerated(list: Circle[]): void {
    this.generated = list;
    this.merged = [...this.generated, ...this.dynamic];
  }

  setDynamic(list: Circle[]): void {
    this.dynamic = list;
    this.merged = [...this.generated, ...this.dynamic];
  }

  get all(): readonly Circle[] {
    return this.merged;
  }

  near(p: THREE.Vector3, radius: number, out: Circle[]): Circle[] {
    for (const c of this.merged) if (c.p.distanceToSquared(p) < (c.r + radius) * (c.r + radius)) out.push(c);
    return out;
  }
}

/** The live world as runtime code sees it. main.ts swaps the planet and the colliders, then calls commit(). */
export class LiveWorld implements WorldQuery {
  readonly registry = new ColliderRegistry();
  private listeners = new Set<(c: Commit) => void>();

  constructor(public planet: Planet) {}

  colliders(near: THREE.Vector3, radius: number, out: Circle[]): Circle[] {
    return this.registry.near(near, radius, out);
  }

  get allColliders(): readonly Circle[] {
    return this.registry.all;
  }

  onCommit(fn: (c: Commit) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Swap in the new planet and generated colliders, then tell the runtime. */
  commit(planet: Planet, generated: Circle[], change: ChangeSet): void {
    const prevPlanet = this.planet;
    this.planet = planet;
    this.registry.setGenerated(generated);
    const c: Commit = { change, full: !!change.full, prevPlanet };
    for (const fn of [...this.listeners]) fn(c);
  }
}
