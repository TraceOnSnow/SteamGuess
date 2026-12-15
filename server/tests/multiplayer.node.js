import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { io as createClient } from 'socket.io-client';
import { createMultiplayerServer } from '../multiplayer/index.js';
import { difficultyPool } from '../multiplayer/catalog.js';
import { createSchema, guessSchema, resumeSchema, settingsSchema } from '../multiplayer/protocol.js';
import { openDatabase, recordMultiplayerMatch } from '../database.js';
import { MemoryRoomStore } from '../multiplayer/roomStore.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const cleanup = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()(); });

const testCatalog = [10, 30].map((appId, index) => ({
  appId,
  name: `Test Game ${appId}`,
  localizedNames: { zh: `测试游戏 ${appId}` },
  releaseDate: `202${index}-01-01`,
  price: { us: { currency: 'USD', regular: index + 1 }, cn: { currency: 'CNY', regular: (index + 1) * 10 } },
  popularity: { current: 100 + index, peak: 1000 + index },
  reviews: { total: 100 + index, positive: 90 + index, negative: 10 },
  tags: { developers: [`Test Dev ${appId}`], publishers: [`Test Pub ${appId}`], userTags: [`Test Tag ${appId}`] },
  difficulty: { score: index * 25, level: index === 0 ? 'easy' : 'normal', source: 'manual' },
  hints: { screenshotUrls: [`https://shared.akamai.steamstatic.com/test/scene-${index}.jpg`] },
}));
function emit(socket, event, payload) { return new Promise(resolve => socket.emit(event, payload, resolve)); }
const upstreamFetches = [];
async function fakeFetch(url) {
  upstreamFetches.push(String(url));
  return new Response(Buffer.from(`image ${url}`), { status: 200, headers: { 'content-type': 'image/jpeg', etag: '"upstream"' } });
}
async function fixture(options = {}) {
  let multiplayer;
  const http = createServer(async (request, response) => {
    if (await multiplayer.serveScreenshot(request, response)) return;
    response.end('ok');
  });
  const dbPath = join(tmpdir(), `steamguess-mp-${randomUUID()}.sqlite`);
  multiplayer = createMultiplayerServer(http, { rootDir: process.cwd(), dbPath, catalog: testCatalog, random: () => 0, countdownMs: 5, nextRoundDelayMs: 5, disconnectGraceMs: 15, roomStore: 'memory', fetchScreenshot: fakeFetch, ...options });
  await multiplayer.ready;
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address();
  const connect = () => createClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], forceNew: true });
  cleanup.push(async () => {
    await multiplayer.close();
    if (http.listening) await new Promise(resolve => http.close(resolve));
    for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
  });
  return { connect, dbPath, multiplayer, port };
}
function waitFor(socket, event) { return new Promise(resolve => socket.once(event, resolve)); }
function waitForWhere(socket, event, predicate) { return new Promise(resolve => { const listener = value => { if (!predicate(value)) return; socket.off(event, listener); resolve(value); }; socket.on(event, listener); }); }

describe('multiplayer server', () => {
  it('uses memory by default without Redis configuration and rejects incomplete Redis configuration', async () => {
    const { multiplayer } = await fixture({ roomStore: '', redisUrl: '' });
    assert.equal(multiplayer.health().roomStore, 'memory');

    const http = createServer();
    assert.throws(() => createMultiplayerServer(http, {
      catalog: testCatalog,
      roomStore: 'redis',
      redisUrl: '',
    }), /STEAMGUESS_REDIS_URL is required/);
  });

  it('builds cumulative multiplayer pools starting at beginner', () => {
    const catalog = ['beginner', 'easy', 'normal', 'hard', 'unrated'].map((level, index) => ({
      appId: index + 1,
      difficulty: { level, score: index * 20 },
    }));

    assert.deepEqual(difficultyPool(catalog, 'beginner').map(game => game.appId), [1]);
    assert.deepEqual(difficultyPool(catalog, 'easy').map(game => game.appId), [1, 2]);
    assert.deepEqual(difficultyPool(catalog, 'normal').map(game => game.appId), [1, 2, 3]);
    assert.deepEqual(difficultyPool(catalog, 'hard').map(game => game.appId), [1, 2, 3, 4]);
    assert.deepEqual(difficultyPool(catalog, 'unrated'), []);
    assert.throws(() => settingsSchema.parse({ difficulty: 'unrated' }));
    assert.equal(settingsSchema.parse({}).currency, 'CNY');
    assert.equal(settingsSchema.parse({
      difficulty: 'beginner',
      bestOf: 1,
      maxPlayers: 2,
      roundTimeSeconds: 120,
    }).difficulty, 'beginner');
  });

  it('runs a server-authoritative 1v1 round without leaking the answer', async () => {
    const { connect, dbPath, multiplayer, port } = await fixture(); const a = connect(); let b = connect(); cleanup.push(async () => { a.close(); b.close(); });
    assert.equal(multiplayer.health().roomStore, 'memory');
    await Promise.all([waitFor(a, 'connect'), waitFor(b, 'connect')]);
    const created = await emit(a, 'room:create', { playerId: 'player_test_alpha_123', displayName: 'A', settings: { difficulty: 'normal', bestOf: 1, roundTimeSeconds: 120 }, commandId: 'command_create_a' });
    assert.equal(created.ok, true); assert.equal('answerAppId' in created.data.room, false);
    const room = created.data.room;
    const joined = await emit(b, 'room:join', { playerId: 'player_test_bravo_456', roomCode: room.code, displayName: 'B', commandId: 'command_join_b' }); assert.equal(joined.ok, true);
    b.close(); b = connect(); await waitFor(b, 'connect');
    const resumed = await emit(b, 'room:resume', { roomCode: room.code, playerId: joined.data.playerId, resumeToken: joined.data.resumeToken });
    assert.equal(resumed.ok, true); assert.equal(resumed.data.room.players.find(player => player.id === joined.data.playerId).connected, true);
    const nonHostStart = await emit(b, 'match:start', { roomId: room.id, commandId: 'command_start_b' }); assert.equal(nonHostStart.ok, false); assert.equal(nonHostStart.error.code, 'NOT_HOST');
    await emit(a, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_ready_a' });
    await emit(b, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_ready_b' });
    const countdownPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'countdown');
    const snapshotPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'playing');
    const started = await emit(a, 'match:start', { roomId: room.id, commandId: 'command_start_a' }); assert.equal(started.ok, true);
    const countdown = await countdownPromise; assert.equal(countdown.activeRound, null); assert.ok(countdown.countdownEndsAt);
    const snapshot = await snapshotPromise;
    assert.equal(snapshot.status, 'playing'); assert.ok(snapshot.activeRound.id); assert.equal(JSON.stringify(snapshot).includes('answerAppId'), false);
    // During the round the screenshots are loaded through the server.
    const proxied = `/api/multiplayer/rooms/${room.id}/rounds/${snapshot.activeRound.id}/screenshots/0`;
    assert.deepEqual(snapshot.activeRound.screenshotUrls, [proxied]);
    assert.equal(JSON.stringify(snapshot).includes('steamstatic'), false);
    upstreamFetches.length = 0;
    for (let i = 0; i < 2; i++) {
      const image = await fetch(`http://127.0.0.1:${port}${proxied}`);
      assert.equal(image.status, 200);
      assert.equal(image.headers.get('content-type'), 'image/jpeg');
      assert.equal(image.headers.get('etag'), null);
      assert.match(image.headers.get('cache-control'), /private/);
      assert.equal(await image.text(), `image ${testCatalog[0].hints.screenshotUrls[0]}`);
    }
    assert.equal(upstreamFetches.length, 1); // cached
    assert.equal((await fetch(`http://127.0.0.1:${port}${proxied.replace(/0$/, '5')}`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}${proxied.replace(snapshot.activeRound.id, `round_${randomUUID()}`)}`)).status, 404);
    assert.equal(snapshot.lastRound, null);
    const endedPromise = waitFor(a, 'round:ended');
    const guessed = await emit(a, 'round:guess', { roomId: room.id, roundId: snapshot.activeRound.id, guessAppId: 10, commandId: 'command_guess_exact_a' });
    assert.equal(guessed.ok, true); assert.equal(guessed.data.feedback.isCorrect, true); assert.deepEqual(Object.keys(guessed.data.feedback.fields), ['price', 'popularity', 'reviews', 'rating', 'releaseDate']); assert.equal(JSON.stringify(guessed).includes('correctValue'), false);
    const ended = await endedPromise; assert.equal(ended.answer.appId, 10); assert.equal(ended.winnerPlayerId, created.data.playerId);
    assert.deepEqual(ended.answer.hints.screenshotUrls, testCatalog[0].hints.screenshotUrls);
    const finished = await emit(b, 'room:resume', { roomCode: room.code, playerId: joined.data.playerId, resumeToken: joined.data.resumeToken });
    assert.equal(finished.data.room.lastRound.answer.appId, 10);
    assert.deepEqual(finished.data.room.lastRound.results, []);
    assert.deepEqual(finished.data.room.lastRound.answer.hints.screenshotUrls, testCatalog[0].hints.screenshotUrls);
    const stored = openDatabase(dbPath); assert.equal(stored.prepare('SELECT COUNT(*) AS count FROM multiplayer_matches').get().count, 1); stored.close();
    const replay = await emit(a, 'round:guess', { roomId: room.id, roundId: snapshot.activeRound.id, guessAppId: 10, commandId: 'command_guess_exact_a' });
    assert.deepEqual(replay, guessed);
    const lobbyPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'lobby');
    const rematchA = await emit(a, 'match:rematch', { roomId: room.id, accept: true, commandId: 'command_rematch_a' }); assert.equal(rematchA.ok, true);
    const rematchB = await emit(b, 'match:rematch', { roomId: room.id, accept: true, commandId: 'command_rematch_b' }); assert.equal(rematchB.ok, true);
    const lobby = await lobbyPromise; assert.equal(lobby.match, null); assert.ok(lobby.players.every(player => !player.ready));
  });

  it('supports a three-player room and enforces its capacity', async () => {
    const { connect } = await fixture();
    const a = connect(); const b = connect(); const c = connect(); const d = connect();
    cleanup.push(async () => { a.close(); b.close(); c.close(); d.close(); });
    await Promise.all([waitFor(a, 'connect'), waitFor(b, 'connect'), waitFor(c, 'connect'), waitFor(d, 'connect')]);
    const created = await emit(a, 'room:create', { playerId: 'player_multi_alpha_123', displayName: 'A', settings: { difficulty: 'normal', bestOf: 1, maxPlayers: 3, roundTimeSeconds: 120 }, commandId: 'command_multi_create' });
    assert.equal(created.ok, true); const room = created.data.room; assert.equal(room.settings.maxPlayers, 3);
    const joinedB = await emit(b, 'room:join', { playerId: 'player_multi_bravo_456', roomCode: room.code, displayName: 'B', commandId: 'command_multi_join_b' });
    const joinedC = await emit(c, 'room:join', { playerId: 'player_multi_charlie_789', roomCode: room.code, displayName: 'C', commandId: 'command_multi_join_c' });
    assert.equal(joinedB.ok, true); assert.equal(joinedC.ok, true);
    const rejected = await emit(d, 'room:join', { playerId: 'player_multi_delta_012', roomCode: room.code, displayName: 'D', commandId: 'command_multi_join_d' });
    assert.equal(rejected.ok, false); assert.equal(rejected.error.code, 'ROOM_FULL');
    await emit(a, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_multi_ready_a' });
    await emit(b, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_multi_ready_b' });
    await emit(c, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_multi_ready_c' });
    const playingPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'playing' && value.players.length === 3);
    const started = await emit(a, 'match:start', { roomId: room.id, commandId: 'command_multi_start' }); assert.equal(started.ok, true);
    const playing = await playingPromise; const endedPromise = waitFor(a, 'round:ended');
    const guessed = await emit(c, 'round:guess', { roomId: room.id, roundId: playing.activeRound.id, guessAppId: 10, commandId: 'command_multi_guess_c' });
    assert.equal(guessed.ok, true); assert.equal(guessed.data.feedback.isCorrect, true);
    const ended = await endedPromise; assert.equal(ended.winnerPlayerId, joinedC.data.playerId);
  });

  it('supports BO3 across multiple authoritative rounds', async () => {
    const { connect } = await fixture(); const a = connect(); const b = connect(); cleanup.push(async () => { a.close(); b.close(); });
    await Promise.all([waitFor(a, 'connect'), waitFor(b, 'connect')]);
    const created = await emit(a, 'room:create', { playerId: 'player_bo3_alpha_123', displayName: 'A', settings: { difficulty: 'normal', bestOf: 3, roundTimeSeconds: 120 }, commandId: 'command_bo3_create' });
    const room = created.data.room;
    const joined = await emit(b, 'room:join', { playerId: 'player_bo3_bravo_456', roomCode: room.code, displayName: 'B', commandId: 'command_bo3_join' }); assert.equal(joined.ok, true);
    await emit(a, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_bo3_ready_a' }); await emit(b, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_bo3_ready_b' });
    const firstPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'playing' && value.match?.roundNumber === 1); await emit(a, 'match:start', { roomId: room.id, commandId: 'command_bo3_start' }); const first = await firstPromise;
    const secondPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'playing' && value.match?.roundNumber === 2); await emit(a, 'round:guess', { roomId: room.id, roundId: first.activeRound.id, guessAppId: 10, commandId: 'command_bo3_guess_1' }); const second = await secondPromise;
    const thirdPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'playing' && value.match?.roundNumber === 3); await emit(b, 'round:guess', { roomId: room.id, roundId: second.activeRound.id, guessAppId: 30, commandId: 'command_bo3_guess_2' }); const third = await thirdPromise;
    const endedPromise = waitFor(a, 'match:ended'); await emit(a, 'round:guess', { roomId: room.id, roundId: third.activeRound.id, guessAppId: 10, commandId: 'command_bo3_guess_3' }); const ended = await endedPromise;
    assert.equal(ended.winnerPlayerId, created.data.playerId); assert.equal(ended.scores[created.data.playerId], 2); assert.equal(ended.scores[joined.data.playerId], 1);
  });

  it('forfeits a round after the reconnect deadline and rejects malicious payloads', async () => {
    const { connect } = await fixture(); const a = connect(); const b = connect(); cleanup.push(async () => { a.close(); b.close(); });
    await Promise.all([waitFor(a, 'connect'), waitFor(b, 'connect')]);
    const invalid = await emit(a, 'room:create', { playerId: 'bad', displayName: 'x'.repeat(100), commandId: 'bad' }); assert.equal(invalid.ok, false); assert.equal(invalid.error.code, 'INVALID_PAYLOAD');
    const created = await emit(a, 'room:create', { playerId: 'player_dc_alpha_123', displayName: 'A', settings: { difficulty: 'normal', bestOf: 1, roundTimeSeconds: 120 }, commandId: 'command_dc_create' }); const room = created.data.room;
    await emit(b, 'room:join', { playerId: 'player_dc_bravo_456', roomCode: room.code, displayName: 'B', commandId: 'command_dc_join' });
    await emit(a, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_dc_ready_a' }); await emit(b, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_dc_ready_b' });
    const playingPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'playing'); await emit(a, 'match:start', { roomId: room.id, commandId: 'command_dc_start' }); await playingPromise;
    const endedPromise = waitFor(a, 'round:ended'); b.close(); const ended = await endedPromise; assert.equal(ended.reason, 'disconnect_timeout'); assert.equal(ended.winnerPlayerId, created.data.playerId);
  });
  it('refuses to seat a new player while a match is under way', { timeout: 5_000 }, async () => {
    const { connect } = await fixture(); const a = connect(); const b = connect(); const c = connect();
    cleanup.push(async () => { a.close(); b.close(); c.close(); });
    await Promise.all([waitFor(a, 'connect'), waitFor(b, 'connect'), waitFor(c, 'connect')]);
    const created = await emit(a, 'room:create', { playerId: 'player_late_alpha_123', displayName: 'A', settings: { difficulty: 'normal', bestOf: 1, roundTimeSeconds: 120 }, commandId: 'command_late_create' });
    const room = created.data.room;
    await emit(b, 'room:join', { playerId: 'player_late_bravo_456', roomCode: room.code, displayName: 'B', commandId: 'command_late_join_b' });
    await emit(a, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_late_ready_a' });
    await emit(b, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_late_ready_b' });
    const playingPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'playing');
    await emit(a, 'match:start', { roomId: room.id, commandId: 'command_late_start' });
    const playing = await playingPromise;
    // A latecomer used to be added to the room but not to the round; ending the round then threw
    // inside the room mutation and the room stayed in "playing" for good.
    const late = await emit(c, 'room:join', { playerId: 'player_late_charlie_789', roomCode: room.code, displayName: 'C', commandId: 'command_late_join_c' });
    assert.equal(late.ok, false); assert.equal(late.error.code, 'ROOM_IN_PROGRESS');
    const endedPromise = waitFor(a, 'round:ended');
    const guessed = await emit(a, 'round:guess', { roomId: room.id, roundId: playing.activeRound.id, guessAppId: 10, commandId: 'command_late_guess_a' });
    assert.equal(guessed.ok, true);
    const ended = await endedPromise; assert.equal(ended.winnerPlayerId, created.data.playerId);
    const afterMatch = await emit(c, 'room:join', { playerId: 'player_late_charlie_789', roomCode: room.code, displayName: 'C', commandId: 'command_late_join_c2' });
    assert.equal(afterMatch.ok, true);
  });

  it('returns to the lobby when a best-of match is left with a single player', { timeout: 5_000 }, async () => {
    const { connect } = await fixture(); const a = connect(); const b = connect(); cleanup.push(async () => { a.close(); b.close(); });
    await Promise.all([waitFor(a, 'connect'), waitFor(b, 'connect')]);
    const created = await emit(a, 'room:create', { playerId: 'player_left_alpha_123', displayName: 'A', settings: { difficulty: 'normal', bestOf: 3, roundTimeSeconds: 120 }, commandId: 'command_left_create' });
    const room = created.data.room;
    await emit(b, 'room:join', { playerId: 'player_left_bravo_456', roomCode: room.code, displayName: 'B', commandId: 'command_left_join' });
    await emit(a, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_left_ready_a' });
    await emit(b, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_left_ready_b' });
    const playingPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'playing');
    await emit(a, 'match:start', { roomId: room.id, commandId: 'command_left_start' });
    await playingPromise;
    // B leaves mid-round: A wins the round, but the next round can never start with one player.
    const lobbyPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'lobby');
    const left = await emit(b, 'room:leave', { roomId: room.id, commandId: 'command_left_leave' }); assert.equal(left.ok, true);
    const lobby = await lobbyPromise;
    assert.equal(lobby.match, null); assert.equal(lobby.players.length, 1); assert.equal(lobby.players[0].ready, false);
  });

  it('keeps the guesses of a player who left before the round ended', { timeout: 5_000 }, async () => {
    const { connect, dbPath } = await fixture(); const a = connect(); const b = connect(); const c = connect();
    cleanup.push(async () => { a.close(); b.close(); c.close(); });
    await Promise.all([waitFor(a, 'connect'), waitFor(b, 'connect'), waitFor(c, 'connect')]);
    const created = await emit(a, 'room:create', { playerId: 'player_kept_alpha_123', displayName: 'A', settings: { difficulty: 'normal', bestOf: 1, roundTimeSeconds: 120 }, commandId: 'command_kept_create' });
    const room = created.data.room;
    await emit(b, 'room:join', { playerId: 'player_kept_bravo_456', roomCode: room.code, displayName: 'B', commandId: 'command_kept_join_b' });
    await emit(c, 'room:join', { playerId: 'player_kept_charlie_789', roomCode: room.code, displayName: 'C', commandId: 'command_kept_join_c' });
    for (const [socket, name] of [[a, 'a'], [b, 'b'], [c, 'c']]) await emit(socket, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: `command_kept_ready_${name}` });
    const playingPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'playing');
    await emit(a, 'match:start', { roomId: room.id, commandId: 'command_kept_start' });
    const playing = await playingPromise;
    await emit(c, 'round:guess', { roomId: room.id, roundId: playing.activeRound.id, guessAppId: 30, commandId: 'command_kept_guess_c' });
    await emit(c, 'room:leave', { roomId: room.id, commandId: 'command_kept_leave_c' });
    const endedPromise = waitFor(a, 'match:ended');
    await emit(a, 'round:guess', { roomId: room.id, roundId: playing.activeRound.id, guessAppId: 10, commandId: 'command_kept_guess_a' });
    await endedPromise;
    const stored = openDatabase(dbPath);
    const rows = stored.prepare('SELECT player_id, guess_count FROM multiplayer_round_players ORDER BY player_id').all();
    stored.close();
    assert.deepEqual(rows.map(row => [row.player_id, row.guess_count]), [['player_kept_alpha_123', 1], ['player_kept_bravo_456', 0], ['player_kept_charlie_789', 1]]);
  });

  it('starts the rematch when the only player who had not accepted leaves', { timeout: 5_000 }, async () => {
    const { connect } = await fixture();
    const a = connect(); const b = connect(); const c = connect();
    cleanup.push(async () => { a.close(); b.close(); c.close(); });
    await Promise.all([waitFor(a, 'connect'), waitFor(b, 'connect'), waitFor(c, 'connect')]);
    const created = await emit(a, 'room:create', { playerId: 'player_rematch_alpha_1', displayName: 'A', settings: { difficulty: 'normal', bestOf: 1, maxPlayers: 3, roundTimeSeconds: 120 }, commandId: 'command_rematch_create' });
    const room = created.data.room;
    await emit(b, 'room:join', { playerId: 'player_rematch_bravo_2', roomCode: room.code, displayName: 'B', commandId: 'command_rematch_join_b' });
    await emit(c, 'room:join', { playerId: 'player_rematch_charlie_3', roomCode: room.code, displayName: 'C', commandId: 'command_rematch_join_c' });
    for (const [socket, name] of [[a, 'a'], [b, 'b'], [c, 'c']]) await emit(socket, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: `command_rematch_ready_${name}` });
    const playingPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'playing');
    await emit(a, 'match:start', { roomId: room.id, commandId: 'command_rematch_start' });
    const playing = await playingPromise;
    const finishedPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'finished');
    await emit(a, 'round:guess', { roomId: room.id, roundId: playing.activeRound.id, guessAppId: 10, commandId: 'command_rematch_guess' });
    await finishedPromise;
    await emit(a, 'match:rematch', { roomId: room.id, accept: true, commandId: 'command_rematch_accept_a' });
    await emit(b, 'match:rematch', { roomId: room.id, accept: true, commandId: 'command_rematch_accept_b' });
    const lobbyPromise = waitForWhere(a, 'room:snapshot', value => value.status === 'lobby');
    assert.equal((await emit(c, 'room:leave', { roomId: room.id, commandId: 'command_rematch_leave_c' })).ok, true);
    const lobby = await lobbyPromise;
    assert.equal(lobby.players.length, 2);
    assert.equal(lobby.match, null);
  });

  it('stores a finished match even when a round player has since left the room', { timeout: 5_000 }, () => {
    const dbPath = join(tmpdir(), `steamguess-record-${randomUUID()}.sqlite`);
    cleanup.push(async () => { for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true }); });
    const db = openDatabase(dbPath);
    const at = new Date(0).toISOString();
    const round = (id, number, winner, playerIds) => ({ id, roundNumber: number, answerAppId: 10, winnerPlayerId: winner, endReason: 'correct', startedAt: at, finishedAt: at, players: playerIds.map(playerId => ({ playerId, outcome: playerId === winner ? 'won' : 'lost', guesses: [10] })) });
    recordMultiplayerMatch(db, {
      id: 'match_left_player', roomCode: 'ABCDE', difficulty: 'normal', bestOf: 3, status: 'finished', winnerPlayerId: 'player_rec_bravo', startedAt: at, finishedAt: at,
      players: ['player_rec_bravo', 'player_rec_charlie'].map(id => ({ id, displayName: id, score: id === 'player_rec_bravo' ? 2 : 0, outcome: id === 'player_rec_bravo' ? 'won' : 'lost', reconnectCount: 0 })),
      rounds: [
        round('round_rec_1', 1, 'player_rec_alpha', ['player_rec_alpha', 'player_rec_bravo', 'player_rec_charlie']),
        round('round_rec_2', 2, 'player_rec_bravo', ['player_rec_bravo', 'player_rec_charlie']),
        round('round_rec_3', 3, 'player_rec_bravo', ['player_rec_bravo', 'player_rec_charlie']),
      ],
    });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM multiplayer_round_players').get().count, 7);
    db.close();
  });

  it('keeps room records small: the answer pool is derived, not stored', { timeout: 5_000 }, async () => {
    const store = new MemoryRoomStore();
    const created = await store.create({ playerId: 'player_small_alpha_123', displayName: 'A', settings: { difficulty: 'hard', maxPlayers: 4 }, socketId: null });
    assert.equal('pool' in created.room, false);
    assert.ok(JSON.stringify({ ...created.room, commandResults: [] }).length < 2_000);
  });

  it('limits room creation, joins, events and connections per client', { timeout: 5_000 }, async () => {
    const { connect } = await fixture({ limits: { roomCreatesPerAddress: 2, roomJoinsPerAddress: 3, eventsPerSocket: 8, connectionsPerAddress: 3 } });
    const a = connect(); const b = connect(); cleanup.push(async () => { a.close(); b.close(); });
    await Promise.all([waitFor(a, 'connect'), waitFor(b, 'connect')]);
    const create = (socket, index) => emit(socket, 'room:create', { playerId: `player_limit_${index}_12345678`, displayName: 'A', commandId: `command_limit_create_${index}` });
    assert.equal((await create(a, 1)).ok, true);
    assert.equal((await create(b, 2)).ok, true);
    // The limit counts the address, not the connection.
    assert.equal((await create(a, 3)).error.code, 'RATE_LIMITED');
    const codes = [];
    for (let index = 0; index < 4; index++) {
      const joined = await emit(b, 'room:join', { playerId: 'player_limit_joiner_1', roomCode: `ZZZZ${index}`, displayName: 'B', commandId: `command_limit_join_${index}` });
      codes.push(joined.error.code);
    }
    assert.deepEqual(codes, ['ROOM_NOT_FOUND', 'ROOM_NOT_FOUND', 'ROOM_NOT_FOUND', 'RATE_LIMITED']);
    // Every event counts towards the per-connection budget, valid or not.
    const results = [];
    // a has sent two events so far; the budget of eight runs out on the seventh of these.
    for (let index = 0; index < 7; index++) results.push((await emit(a, 'lobby:set-ready', { roomId: 'not-a-room', ready: true, commandId: `command_limit_ready_${index}` })).error.code);
    assert.notEqual(results.at(-2), 'RATE_LIMITED');
    assert.equal(results.at(-1), 'RATE_LIMITED');
    // A third connection is accepted, a fourth from the same address is refused.
    const c = connect(); cleanup.push(async () => { c.close(); });
    await waitFor(c, 'connect');
    const d = connect(); cleanup.push(async () => { d.close(); });
    const refused = await waitFor(d, 'connect_error');
    assert.match(refused.message, /Too many connections/);
    // Closing a connection frees its slot.
    a.close();
    await delay(50);
    const e = connect(); cleanup.push(async () => { e.close(); });
    await waitFor(e, 'connect');
  });

  it('refuses new rooms once the server-wide room limit is reached', { timeout: 5_000 }, async () => {
    const { connect } = await fixture({ limits: { maxRooms: 1 } });
    const a = connect(); cleanup.push(async () => { a.close(); });
    await waitFor(a, 'connect');
    assert.equal((await emit(a, 'room:create', { playerId: 'player_cap_alpha_123', displayName: 'A', commandId: 'command_cap_create_1' })).ok, true);
    const second = await emit(a, 'room:create', { playerId: 'player_cap_bravo_456', displayName: 'B', commandId: 'command_cap_create_2' });
    assert.equal(second.error.code, 'SERVER_BUSY');
  });

  it('only proxies catalog screenshots from the Steam image hosts', { timeout: 5_000 }, async () => {
    const good = 'https://shared.akamai.steamstatic.com/test/good.jpg';
    const urls = [
      good,
      'http://shared.akamai.steamstatic.com/test/plain-http.jpg',
      'https://example.com/test/other-host.jpg',
      'https://cdn.cloudflare.steamstatic.com/test/not-an-image.jpg',
      'https://cdn.cloudflare.steamstatic.com/test/too-large.jpg',
      'https://cdn.cloudflare.steamstatic.com/test/declared-too-large.jpg',
    ];
    const catalog = testCatalog.map(game => game.appId === 10 ? { ...game, hints: { screenshotUrls: urls } } : game);
    const fetched = [];
    const fetchScreenshot = async (url, options) => {
      fetched.push(String(url));
      assert.equal(options.redirect, 'error');
      if (url.endsWith('not-an-image.jpg')) return new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } });
      if (url.endsWith('too-large.jpg') && !url.includes('declared')) return new Response(Buffer.alloc(5 * 1024 * 1024 + 1), { status: 200, headers: { 'content-type': 'image/jpeg' } });
      if (url.endsWith('declared-too-large.jpg')) return new Response('x', { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(6 * 1024 * 1024) } });
      return new Response('jpeg', { status: 200, headers: { 'content-type': 'image/jpeg' } });
    };
    const { connect, port } = await fixture({ catalog, fetchScreenshot });
    const a = connect(); const b = connect(); cleanup.push(async () => { a.close(); b.close(); });
    await Promise.all([waitFor(a, 'connect'), waitFor(b, 'connect')]);
    const created = await emit(a, 'room:create', { playerId: 'player_proxy_alpha_123', displayName: 'A', settings: { difficulty: 'normal', bestOf: 1, roundTimeSeconds: 120 }, commandId: 'command_proxy_create' });
    const room = created.data.room;
    await emit(b, 'room:join', { playerId: 'player_proxy_bravo_456', roomCode: room.code, displayName: 'B', commandId: 'command_proxy_join' });
    await emit(a, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_proxy_ready_a' });
    await emit(b, 'lobby:set-ready', { roomId: room.id, ready: true, commandId: 'command_proxy_ready_b' });
    const playing = waitForWhere(a, 'room:snapshot', value => value.status === 'playing');
    await emit(a, 'match:start', { roomId: room.id, commandId: 'command_proxy_start' });
    const snapshot = await playing;
    assert.equal(snapshot.activeRound.screenshotUrls.length, urls.length);
    const status = async (path, init) => (await fetch(`http://127.0.0.1:${port}${path}`, init)).status;
    const [ok, plainHttp, otherHost, notImage, tooLarge, declaredTooLarge] = snapshot.activeRound.screenshotUrls;
    assert.equal(await status(ok), 200);
    assert.equal(await status(ok, { method: 'POST' }), 405);
    assert.equal(await status(plainHttp), 404);
    assert.equal(await status(otherHost), 404);
    assert.equal(await status(notImage), 502);
    assert.equal(await status(tooLarge), 502);
    assert.equal(await status(declaredTooLarge), 502);
    assert.equal(await status(ok.replace(room.id, `room_${randomUUID()}`)), 404);
    // Neither the plain-http address nor the foreign host was ever requested.
    assert.deepEqual(fetched.filter(url => url.includes('plain-http') || url.includes('example.com')), []);
    // A failed image is not cached: the next request goes upstream again.
    const before = fetched.length;
    assert.equal(await status(notImage), 502);
    assert.equal(fetched.length, before + 1);
  });
});

describe('multiplayer payloads', () => {
  const base = { playerId: 'player_payload_123', commandId: 'command_payload' };
  it('drops control characters from display names', () => {
    assert.equal(createSchema.parse({ ...base, displayName: ' Ann\u0000\n\u001b[31m ' }).displayName, 'Ann[31m');
    assert.equal(createSchema.safeParse({ ...base, displayName: '\u0007\t' }).success, false);
    assert.equal(createSchema.parse({ ...base, displayName: '玩家 🎮' }).displayName, '玩家 🎮');
  });
  it('accepts only ids in the shape the server issues', () => {
    const roomId = `room_${randomUUID()}`;
    const roundId = `round_${randomUUID()}`;
    assert.equal(guessSchema.safeParse({ commandId: 'command_guess', roomId, roundId, guessAppId: 10 }).success, true);
    assert.equal(guessSchema.safeParse({ commandId: 'command_guess', roomId: 'room_../../x', roundId, guessAppId: 10 }).success, false);
    assert.equal(guessSchema.safeParse({ commandId: 'command_guess', roomId, roundId: 'round_whatever', guessAppId: 10 }).success, false);
    assert.equal(resumeSchema.safeParse({ roomCode: 'ABCDE', playerId: 'someone-else', resumeToken: 'a'.repeat(43) }).success, false);
    assert.equal(resumeSchema.safeParse({ roomCode: 'ABCDE', playerId: base.playerId, resumeToken: 'a'.repeat(43) }).success, true);
  });
});

