import { z } from 'zod';

export const commandSchema = z.object({ commandId: z.string().min(8).max(100) });
export const settingsSchema = z.object({
  difficulty: z.enum(['beginner', 'easy', 'normal', 'hard']).default('normal'),
  // Prices are compared in one currency for the whole room (the host's language).
  currency: z.enum(['CNY', 'USD']).default('CNY'),
  bestOf: z.union([z.literal(1), z.literal(3), z.literal(5)]).default(1),
  maxPlayers: z.number().int().min(2).max(8).default(4),
  roundTimeSeconds: z.number().int().min(30).max(600).default(120),
}).strict();
const playerIdSchema = z.string().regex(/^player_[A-Za-z0-9_-]{8,90}$/);
// Control characters (line breaks, tabs, escapes) are dropped from names before the length check.
const displayNameSchema = z.string().max(64).transform(value => value.replace(/\p{Cc}/gu, '').trim()).pipe(z.string().min(1).max(32));
const roomCodeSchema = z.string().regex(/^[A-Z0-9]{4,8}$/);
// Room and round ids are issued by the server (see roomStore.js and matchEngine.js).
const roomIdSchema = z.string().regex(/^room_[0-9a-f-]{36}$/);
const roundIdSchema = z.string().regex(/^round_[0-9a-f-]{36}$/);
export const createSchema = commandSchema.extend({ playerId: playerIdSchema, displayName: displayNameSchema, settings: settingsSchema.optional() });
export const joinSchema = commandSchema.extend({ playerId: playerIdSchema, roomCode: roomCodeSchema, displayName: displayNameSchema });
export const resumeSchema = z.object({ roomCode: roomCodeSchema, playerId: playerIdSchema, resumeToken: z.string().regex(/^[A-Za-z0-9_-]{20,200}$/) });
export const roomSchema = commandSchema.extend({ roomId: roomIdSchema });
export const readySchema = roomSchema.extend({ ready: z.boolean() });
export const settingsUpdateSchema = roomSchema.extend({ settings: settingsSchema, expectedVersion: z.number().int().nonnegative() });
export const guessSchema = roomSchema.extend({ roundId: roundIdSchema, guessAppId: z.number().int().positive().max(2 ** 31 - 1) });
export const surrenderSchema = roomSchema.extend({ roundId: roundIdSchema });
export const rematchSchema = roomSchema.extend({ accept: z.boolean() });

export function ok(data, stateVersion) { return { ok: true, data, ...(stateVersion === undefined ? {} : { stateVersion }) }; }
export function fail(code, message) { return { ok: false, error: { code, message } }; }
