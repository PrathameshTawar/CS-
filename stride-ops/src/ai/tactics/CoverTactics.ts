/**
 * CoverTactics.ts
 *
 * 100% procedural cover-evaluation and cover-to-cover flank pathing.
 * Queries PhysicsWorld blocks and raycasts to find occluded cover spots
 * and chain them into tactical flank routes when a squad is pinned down.
 *
 * @module AI
 */

import * as THREE from 'three';
import { PhysicsWorld } from '../../physics/core/PhysicsWorld';
import type { BlockInstance } from '../../gameplay/maps/MapGenerator';

export interface CoverFlankOptions {
  /** Flank direction relative to the threat (+1 or -1). Defaults to 1. */
  side?: 1 | -1;
  /** Maximum intermediate cover hops before the final flank anchor. Defaults to 2. */
  maxHops?: number;
  /** Lateral distance from threat for the final flank anchor (meters). Defaults to 8. */
  flankDistance?: number;
  /** Maximum search radius for cover blocks around the origin/threat (meters). Defaults to 36. */
  searchRadius?: number;
}

interface CoverCandidate {
  block: BlockInstance;
  pos: THREE.Vector3;
  occluded: boolean;
}

function isUsableCoverBlock(b: BlockInstance): boolean {
  // Tall enough to crouch/stand behind, not a giant floor slab.
  return b.hy >= 0.6 && b.hx < 12 && b.hz < 12;
}

function computeCoverSpotBehindBlock(
  block: BlockInstance,
  threatPos: THREE.Vector3,
  groundY: number
): THREE.Vector3 {
  const dx = block.x - threatPos.x;
  const dz = block.z - threatPos.z;
  const len = Math.hypot(dx, dz);
  const nx = len > 1e-4 ? dx / len : 0;
  const nz = len > 1e-4 ? dz / len : 1;
  const standoff = Math.max(block.hx, block.hz) + 1.0;
  return new THREE.Vector3(
    block.x + nx * standoff,
    groundY,
    block.z + nz * standoff
  );
}

function isOccludedFromThreat(
  spot: THREE.Vector3,
  threatPos: THREE.Vector3,
  physics: PhysicsWorld
): boolean {
  const eyeThreat = { x: threatPos.x, y: threatPos.y + 1.4, z: threatPos.z };
  const eyeSpot = { x: spot.x, y: spot.y + 1.0, z: spot.z };
  const dx = eyeSpot.x - eyeThreat.x;
  const dy = eyeSpot.y - eyeThreat.y;
  const dz = eyeSpot.z - eyeThreat.z;
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 0.5) return false;
  const hit = physics.raycast(eyeThreat, { x: dx / dist, y: dy / dist, z: dz / dist }, dist - 0.3);
  return hit !== null;
}

function gatherCoverCandidates(
  origin: THREE.Vector3,
  threatPos: THREE.Vector3,
  physics: PhysicsWorld,
  searchRadius: number
): CoverCandidate[] {
  const candidates: CoverCandidate[] = [];
  const rSq = searchRadius * searchRadius;
  for (const block of physics.getBlocks()) {
    if (!isUsableCoverBlock(block)) continue;
    const dx = block.x - origin.x;
    const dz = block.z - origin.z;
    if (dx * dx + dz * dz > rSq) continue;
    const pos = computeCoverSpotBehindBlock(block, threatPos, origin.y);
    const occluded = isOccludedFromThreat(pos, threatPos, physics);
    candidates.push({ block, pos, occluded });
  }
  return candidates;
}

/**
 * Find the best nearby cover spot behind a block occluded from the threat.
 * Returns null if no usable cover blocks exist within maxDistance.
 */
export function findNearestCoverSpot(
  origin: THREE.Vector3,
  threatPos: THREE.Vector3,
  physics: PhysicsWorld,
  maxDistance = 16
): THREE.Vector3 | null {
  const candidates = gatherCoverCandidates(origin, threatPos, physics, maxDistance);
  if (candidates.length === 0) return null;

  let best: CoverCandidate | null = null;
  let bestScore = -Infinity;
  for (const c of candidates) {
    const dist = origin.distanceTo(c.pos);
    if (dist > maxDistance) continue;
    // Prefer occluded cover that isn't right on top of the threat
    const threatDist = c.pos.distanceTo(threatPos);
    const score = (c.occluded ? 20 : 0) - dist + Math.min(threatDist, 12) * 0.4;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best ? best.pos.clone() : null;
}

/**
 * Compute a procedural cover-to-cover flank path around a threat.
 * Chains occluded cover spots that progress laterally toward the flank goal,
 * falling back to a 2-waypoint curved arc if no cover blocks are nearby.
 */
export function computeCoverFlankPath(
  origin: THREE.Vector3,
  threatPos: THREE.Vector3,
  physics: PhysicsWorld,
  options: CoverFlankOptions = {}
): THREE.Vector3[] {
  const side = options.side ?? 1;
  const maxHops = options.maxHops ?? 2;
  const flankDistance = options.flankDistance ?? 8;
  const searchRadius = options.searchRadius ?? 36;

  const toThreat = new THREE.Vector3(threatPos.x - origin.x, 0, threatPos.z - origin.z);
  if (toThreat.lengthSq() < 1e-4) {
    toThreat.set(0, 0, 1);
  } else {
    toThreat.normalize();
  }
  const perp = new THREE.Vector3(-toThreat.z * side, 0, toThreat.x * side);

  // Final flank anchor: lateral and slightly offset from the threat's facing
  const flankGoal = new THREE.Vector3(
    threatPos.x + perp.x * flankDistance,
    origin.y,
    threatPos.z + perp.z * flankDistance
  );

  const candidates = gatherCoverCandidates(origin, threatPos, physics, searchRadius);
  const waypoints: THREE.Vector3[] = [];
  const used = new Set<BlockInstance>();
  let current = origin.clone();

  for (let hop = 0; hop < maxHops; hop++) {
    const currentToGoal = current.distanceTo(flankGoal);
    let best: CoverCandidate | null = null;
    let bestScore = -Infinity;

    for (const c of candidates) {
      if (used.has(c.block)) continue;
      const stepDist = current.distanceTo(c.pos);
      if (stepDist < 1.5 || stepDist > 18) continue;
      const nextToGoal = c.pos.distanceTo(flankGoal);
      const progress = currentToGoal - nextToGoal;
      if (progress <= 0.5) continue;

      // Score: progress toward flank goal + cover occlusion bonus - detour penalty
      const score = progress * 1.5 + (c.occluded ? 12 : 0) - stepDist * 0.25;
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }

    if (!best) break;
    used.add(best.block);
    waypoints.push(best.pos.clone());
    current = best.pos;
  }

  // If no cover blocks were chained, insert an intermediate lateral arc point
  // so the flanker swings wide instead of charging straight into the line of fire.
  if (waypoints.length === 0) {
    const mid = origin
      .clone()
      .lerp(flankGoal, 0.5)
      .addScaledVector(perp, flankDistance * 0.45);
    mid.y = origin.y;
    waypoints.push(mid);
  }

  waypoints.push(flankGoal);
  return waypoints;
}
