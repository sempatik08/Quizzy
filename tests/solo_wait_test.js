'use strict';

/**
 * No dead wait against a bot or ghost.
 *
 * A player alone against a virtual opponent used to sit out the clock after
 * answering (right or wrong) until the bot's planned moment came — with the
 * easy bot that is often 10+ seconds of nothing. Once every person has
 * answered, the virtual answer must go in at once (scored at its planned time)
 * and the round must close.
 *
 * Runs its own server with the bot at real speed (no QUIZZY_BOT_TIME_SCALE),
 * so a regression shows as a multi-second wait.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3093;
process.env.QUIZZY_SOCKET_URL = `http://localhost:${PORT}`;

const { createReporter, sleep, waitFor, makeClient, answerFor, RATE_GAP } = require('./helpers');

const r = createReporter('SOLO VS BOT — NO DEAD WAIT');
const storeFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'quizzy-solowait-')), 'rooms.json');

function startServer() {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PORT: String(PORT),
      SOCKET_PORT: String(PORT),
      QUIZZY_STORE_FILE: storeFile,
      REDIS_URL: '',
      QUIZZY_FFA_REVEAL_MS: '250',
    };
    delete env.QUIZZY_BOT_TIME_SCALE;
    const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
      env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const onData = (buf) => {
      out += buf.toString();
      if (out.includes('Room persistence:')) resolve(proc);
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    setTimeout(() => reject(new Error(`server did not start: ${out.slice(0, 400)}`)), 15000);
  });
}

const qNum = (c) => c.room?.ffa?.questionNumber ?? 0;
const open = (c, n) => c.room?.phase === 'question' && qNum(c) === n && !c.room.activeQuestion?.revealed;

async function run() {
  r.banner();
  const server = await startServer();
  const human = makeClient('Yalniz');
  human.found = null;
  human.s.on('match:found', (p) => { human.found = p; human.playerId = p.playerId; human.room = p.room; });

  try {
    r.section('Easy bot, real speed');
    human.s.emit('match:bot', { playerName: 'Yalniz', level: 'easy' });
    await waitFor(() => human.found, 'bot match found');
    const botId = human.room.botMatch.botId;
    await sleep(RATE_GAP);
    human.s.emit('category:pick', { category: 'general' });

    const waits = [];
    let botAnswers = 0;
    let botLate = 0;
    for (let n = 1; n <= 4; n++) {
      await waitFor(() => open(human, n), `round ${n} open`, 8000);
      await sleep(RATE_GAP);
      const right = answerFor(human.room);
      // Odd rounds wrong, even rounds right: both must close at once.
      const pick = n % 2 ? ['A', 'B', 'C', 'D'].find((k) => k !== right) : right;
      const t0 = Date.now();
      human.s.emit('vote:cast', { optionKey: pick });
      await waitFor(() => human.room.ffa.lastRound?.questionNumber === n, `round ${n} scored`, 25000);
      waits.push(Date.now() - t0);
      const res = human.room.ffa.lastRound.results[botId];
      if (res?.optionKey) botAnswers += 1;
      if (res?.isCorrect && !(res.points > 0)) botLate += 1;
      r.check(`round ${n} (${n % 2 ? 'wrong' : 'right'} answer): closes right after the human answers`,
        waits.at(-1) < 1500, `${waits.at(-1)} ms`);
    }
    r.check('the bot still answers (fast-forwarded, not dropped)', botAnswers >= 2, `${botAnswers}/4`);
    r.check('a right bot answer is still scored', botLate === 0);
  } catch (err) {
    r.check(`unexpected error: ${err.message}`, false, human.errors.join(' | '));
  } finally {
    human.s.close();
    server.kill('SIGKILL');
  }
  process.exit(r.finish());
}

run();
