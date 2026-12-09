// The player's view of the colliders: every 0.25 s, the ones within reach of the player, read from the
// live world (core/query.ts). The world's ColliderRegistry is filled at each commit from the generated
// village and trees, so there is nothing to poll and nothing to wait for after a rebuild.
import type * as THREE from 'three';
import type { Circle, WorldQuery } from '../core/query';

/** Colliders whose circle comes within this distance of the player go into the near list. */
const REACH = 14;

export class ColliderSet {
  private nextNear = 0;
  /** The colliders near the player, refreshed by update(). The controller holds this array. */
  readonly near: Circle[] = [];

  constructor(private readonly world: WorldQuery) {}

  /** Refresh the near list on the next update (the world was committed). */
  reset() {
    this.near.length = 0;
    this.nextNear = 0;
  }

  get count() {
    return this.world.allColliders.length;
  }

  get list(): readonly Circle[] {
    return this.world.allColliders;
  }

  /** Call every frame with the play clock; cheap. */
  update(t: number, pos: THREE.Vector3) {
    if (t < this.nextNear) return;
    this.nextNear = t + 0.25;
    this.near.length = 0;
    this.world.colliders(pos, REACH, this.near);
  }
}
