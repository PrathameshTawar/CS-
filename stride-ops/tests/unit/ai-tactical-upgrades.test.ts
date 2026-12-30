/**
 * ai-tactical-upgrades.test.ts
 *
 * Unit tests for procedural tactical AI & Director upgrades:
 *  - Suppression / pinned-down detection & decay
 *  - Cover-to-cover flank pathing through PhysicsWorld cover blocks
 *  - Coordinated squad flash/smoke pushes before/during advancing
 *  - Director dynamic pacing scaled by player accuracy and health
 */

import * as THREE from 'three';
import { EventBus } from '../../src/engine/events/EventBus';
import { PhysicsWorld } from '../../src/physics/core/PhysicsWorld';
import { NavGrid } from '../../src/gameplay/maps/NavGrid';
import { EnemyController, AIState } from '../../src/ai/core/EnemyController';
import { SquadManager } from '../../src/ai/core/SquadManager';
import { ENEMY_CLASSES, EnemyClassDef } from '../../src/ai/classes/EnemyClasses';
import { computeCoverFlankPath, findNearestCoverSpot } from '../../src/ai/tactics/CoverTactics';
import { SquadCommander } from '../../src/modes/ai/SquadCommander';
import {
  DirectorAgent,
  DIRECTOR_COMMAND_EVENT,
  DIRECTOR_PACING_EVENT,
  DirectorPacingProfile,
} from '../../src/modes/ai/DirectorAgent';
import { GAME_EVENTS, SquadEvent } from '../../src/gameplay/core/GameTypes';
import type { BlockInstance } from '../../src/gameplay/maps/MapGenerator';
import type { AdaptationCommand, Difficulty, TelemetryFrame } from '../../src/modes/GameMode';

function makeNavGrid(): NavGrid {
  const grid = new NavGrid({ width: 40, depth: 40, cellSize: 1.5 });
  for (let x = 0; x < 40; x++) {
    for (let z = 0; z < 40; z++) {
      grid.setCell(x, z, true, 0.1);
    }
  }
  return grid;
}

function makeBlock(x: number, z: number, hx = 1.2, hy = 1.5, hz = 1.2): BlockInstance {
  return {
    x,
    y: hy,
    z,
    hx,
    hy,
    hz,
    material: 'concrete',
    destructible: false,
    color: 0x888888,
  };
}

function makeEnemy(
  bus: EventBus,
  physics: PhysicsWorld,
  grid: NavGrid,
  id: number,
  x: number,
  z: number,
  classDef: EnemyClassDef = ENEMY_CLASSES.scout
): EnemyController {
  return new EnemyController(bus, physics, {
    id,
    name: `Enemy ${id}`,
    classDef,
    navGrid: grid,
    spawn: { x, y: 0, z },
    random: () => 0.1,
  });
}

describe('Cover-to-cover flanking & suppression', () => {
  it('builds suppression on incoming fire, marks enemy pinned, and decays over time', () => {
    const bus = new EventBus();
    const physics = new PhysicsWorld([], { width: 90, depth: 90, height: 20 });
    const grid = makeNavGrid();
    const enemy = makeEnemy(bus, physics, grid, 1, 5, 5);
    const playerPos = new THREE.Vector3(20, 1.5, 5);
    enemy.onSquadContact(playerPos);

    expect(enemy.isPinned()).toBe(false);
    enemy.onShotAt(playerPos);
    expect(enemy.getSuppression()).toBeCloseTo(0.35, 2);
    expect(enemy.isPinned()).toBe(false);

    enemy.onShotAt(playerPos);
    expect(enemy.getSuppression()).toBeCloseTo(0.7, 2);
    expect(enemy.isPinned()).toBe(true);

    // Decay over 2 seconds (0.2/s -> 0.4 reduction -> 0.30, unpinned)
    enemy.update(2.0, playerPos, true, 2);
    expect(enemy.isPinned()).toBe(false);
  });

  it('selects occluded cover-to-cover flank waypoints around PhysicsWorld blocks', () => {
    const blocks: BlockInstance[] = [
      makeBlock(8, 10),
      makeBlock(14, 13),
    ];
    const physics = new PhysicsWorld(blocks, { width: 90, depth: 90, height: 20 });
    const origin = new THREE.Vector3(4, 0, 5);
    const threat = new THREE.Vector3(20, 0, 5);

    const nearCover = findNearestCoverSpot(origin, threat, physics);
    expect(nearCover).not.toBeNull();

    const path = computeCoverFlankPath(origin, threat, physics, { side: 1, maxHops: 2 });
    expect(path.length).toBeGreaterThanOrEqual(2);
    // Final waypoint should be laterally offset from the threat
    const last = path[path.length - 1];
    expect(Math.abs(last.z - threat.z)).toBeGreaterThan(5);
  });

  it('assigns an unpinned squad member to flank through cover when another is pinned', () => {
    const bus = new EventBus();
    const blocks: BlockInstance[] = [makeBlock(10, 10), makeBlock(15, 12)];
    const physics = new PhysicsWorld(blocks, { width: 90, depth: 90, height: 20 });
    const grid = makeNavGrid();
    const manager = new SquadManager(bus, 50);

    const heavy = makeEnemy(bus, physics, grid, 1, 5, 5, ENEMY_CLASSES.heavy);
    const scout = makeEnemy(bus, physics, grid, 2, 6, 6, ENEMY_CLASSES.scout);
    const squad = manager.createSquad([heavy, scout]);

    const playerPos = new THREE.Vector3(22, 1.5, 5);
    heavy.onSquadContact(playerPos);
    scout.onSquadContact(playerPos);

    // Pin down the heavy
    heavy.addSuppression(0.8);
    expect(squad.isPinned()).toBe(true);

    squad.update(1.0, playerPos);

    expect(scout.role).toBe('flank');
    expect(heavy.role).toBe('suppress');
    expect(scout.coverTarget).not.toBeNull();
    expect(scout.getCoverPath().length).toBeGreaterThanOrEqual(1);
  });
});

describe('Coordinated flash/smoke pushes', () => {
  it('coordinates a smoke push when the squad is pinned down', () => {
    const bus = new EventBus();
    const physics = new PhysicsWorld([makeBlock(12, 8)], { width: 90, depth: 90, height: 20 });
    const grid = makeNavGrid();
    const manager = new SquadManager(bus, 50);
    const events: SquadEvent[] = [];
    const thrown: { type: 'smoke' | 'flash'; sourceId: number }[] = [];
    bus.on<SquadEvent>(GAME_EVENTS.SQUAD, (e) => events.push(e));

    const commander = new SquadCommander(bus, manager, {
      now: () => 10,
      random: () => 0.1,
      refreshInterval: 1.0,
      getDifficulty: () => 'hard',
      onThrowGrenade: (type, _origin, _aim, sourceId) => {
        thrown.push({ type, sourceId });
      },
    });

    const eng = makeEnemy(bus, physics, grid, 1, 5, 5, ENEMY_CLASSES.engineer);
    const scout = makeEnemy(bus, physics, grid, 2, 7, 5, ENEMY_CLASSES.scout);
    manager.createSquad([eng, scout]);

    const playerPos = new THREE.Vector3(25, 1.5, 5);
    eng.onSquadContact(playerPos);
    scout.onSquadContact(playerPos);
    eng.getPerceptionMemory().seesPlayer = true;
    eng.addSuppression(0.85); // squad is pinned

    commander.update(1.0, playerPos);

    expect(thrown).toEqual([{ type: 'smoke', sourceId: eng.id }]);
    const pushEvent = events.find((e) => e.type === 'push');
    expect(pushEvent).toBeDefined();
    expect(pushEvent?.utility).toBe('smoke');
    expect(scout.role).toBe('flank');
    expect(scout.coverTarget).not.toBeNull();
  });

  it('coordinates a flash push when advancing at close range', () => {
    const bus = new EventBus();
    const physics = new PhysicsWorld([], { width: 90, depth: 90, height: 20 });
    const grid = makeNavGrid();
    const manager = new SquadManager(bus, 50);
    const thrown: { type: 'smoke' | 'flash'; sourceId: number }[] = [];

    let now = 0;
    // Suppress flankChance so Priority 4.5 (push) triggers at close range
    const commander = new SquadCommander(bus, manager, {
      now: () => now,
      random: () => 0.1,
      refreshInterval: 1.0,
      getDifficulty: () => 'hard',
      tuning: { flankChance: 0, pushChance: 1.0 },
      onThrowGrenade: (type, _origin, _aim, sourceId) => {
        thrown.push({ type, sourceId });
      },
    });

    const a = makeEnemy(bus, physics, grid, 1, 5, 5, ENEMY_CLASSES.engineer);
    const b = makeEnemy(bus, physics, grid, 2, 6, 6, ENEMY_CLASSES.scout);
    manager.createSquad([a, b]);

    const playerPos = new THREE.Vector3(14, 1.5, 5); // <= 18m -> flash breach
    a.onSquadContact(playerPos);
    b.onSquadContact(playerPos);
    a.getPerceptionMemory().seesPlayer = true;

    // Opening tick establishes engagement; second tick coordinates the flash push
    commander.update(1.0, playerPos);
    now = 2;
    commander.update(1.0, playerPos);

    expect(thrown).toEqual([{ type: 'flash', sourceId: a.id }]);
    expect(commander.getOrderHistory().some((o) => o.type === 'push' && o.utility === 'flash')).toBe(true);
    expect(b.state).toBe(AIState.Combat);
    expect(b.coverTarget).not.toBeNull();
  });
});

describe('DirectorAgent dynamic pacing (accuracy & health)', () => {
  function makeFrame(overrides: Partial<TelemetryFrame> = {}): TelemetryFrame {
    return {
      timestamp: 0,
      health: 100,
      maxHealth: 100,
      armor: 0,
      kills: 0,
      killStreak: 0,
      deaths: 0,
      shotsFired: 0,
      shotsHit: 0,
      missionProgress: 0,
      missionTarget: 0,
      moving: true,
      firing: true,
      secondsIdle: 0,
      lowHealthSeconds: 0,
      ...overrides,
    };
  }

  it('scales intensity, aggression, and spawn rate with player accuracy and health', () => {
    const bus = new EventBus();
    const pacings: DirectorPacingProfile[] = [];
    bus.on<DirectorPacingProfile>(DIRECTOR_PACING_EVENT, (p) => pacings.push(p));

    let nowMs = 0;
    const director = new DirectorAgent(bus, {
      getDifficulty: () => 'normal',
      now: () => nowMs,
      random: () => 0,
    });

    const high = director.computePacing(
      makeFrame({ health: 95, maxHealth: 100, shotsFired: 20, shotsHit: 18, killStreak: 6 })
    );
    const low = director.computePacing(
      makeFrame({ health: 25, maxHealth: 100, shotsFired: 20, shotsHit: 3, killStreak: 0 })
    );

    expect(high.intensity).toBeGreaterThan(low.intensity);
    expect(high.aggressionMultiplier).toBeGreaterThan(low.aggressionMultiplier);
    expect(high.spawnRateMultiplier).toBeGreaterThan(low.spawnRateMultiplier);
    expect(high.cooldownScale).toBeLessThan(low.cooldownScale);
    expect(['pressure', 'overwhelm']).toContain(high.tier);
    expect(low.tier).toBe('ease');

    // Heartbeat emits DIRECTOR_PACING_EVENT
    nowMs += 1000;
    director.update(1);
    expect(pacings.length).toBe(1);
  });

  it('spawns pressure enemies on high accuracy + high health and eases difficulty on low accuracy + low health', () => {
    const bus = new EventBus();
    const commands: AdaptationCommand[] = [];
    bus.on<AdaptationCommand>(DIRECTOR_COMMAND_EVENT, (c) => commands.push(c));

    let diff: Difficulty = 'normal';
    const director = new DirectorAgent(bus, {
      getDifficulty: () => diff,
      now: () => 10_000,
      random: () => 0,
    });

    const pressureCmds = director.evaluate(
      makeFrame({ health: 90, maxHealth: 100, shotsFired: 12, shotsHit: 10 })
    );
    expect(pressureCmds.some((c) => c.kind === 'spawn_enemies')).toBe(true);

    diff = 'hard';
    const reliefCmds = director.evaluate(
      makeFrame({ health: 30, maxHealth: 100, shotsFired: 12, shotsHit: 2 })
    );
    expect(reliefCmds).toContainEqual({ kind: 'adjust_difficulty', difficulty: 'easy', ramp: 'ease' });
  });

  it('feeds Director aggression multiplier into SquadCommander tuning', () => {
    const bus = new EventBus();
    const manager = new SquadManager(bus, 50);
    let agg = 1.4;
    const commander = new SquadCommander(bus, manager, {
      getDifficulty: () => 'normal',
      getAggressionMultiplier: () => agg,
    });

    const highTuning = commander.currentTuning();
    agg = 0.6;
    const lowTuning = commander.currentTuning();

    expect(highTuning.pushChance).toBeGreaterThan(lowTuning.pushChance);
    expect(highTuning.flankChance).toBeGreaterThan(lowTuning.flankChance);
    expect(highTuning.pushCooldown).toBeLessThan(lowTuning.pushCooldown);
  });
});
