// Rules are shared by the offline simulator and the authoritative Admin scorer.
// A turn is always evaluated against the board selected by the server.
export const games = {
  rush: 'Packet Rush',
  echo: 'Echo Grid',
  circuit: 'Circuit Flip',
  sprint: 'Skyline Sprint',
} as const;
export type Game = keyof typeof games;
// Start in the middle. Each excursion to a random side (x) returns via
// centre (1), so the next lane never needs a double swipe. Vary the poses too.
const sprintCourses = [
  '1xj1s',
  '1jxs1x',
  '1x1jsx',
  '1jsx1xj',
  '1xj1sx1',
  '1js1x1xs',
  '1x1jxs1j',
  '1jx1s1xjs',
];
export const rounds = sprintCourses.length;
export const runLifetimeMs = 10 * 60 * 1000;
export const circuitLimit = 12;
export const gateMs = (round: number) => 1500 - 75 * round;
export const noteMs = (round: number) => 720 - 22 * round;
export const sprintMs = (round: number) => 1850 - 90 * round;
export const sprintLength = (round: number) => sprintCourses[round]?.length ?? 0;
export const echoLength = (round: number) => 3 + Math.floor(round / 2);
export const circuitDepth = (round: number) => 2 + Math.floor(round / 2);
export const solved = '111111111';

// Index by pose (run, jump, slide), then by lane (left, middle, right).
export function sprintHit(hazard: string, move: number) {
  if (!Number.isInteger(move) || move < 0 || move > 8) return false;
  if (hazard === '3') return move >= 3 && move <= 5;
  if (hazard === '4') return move >= 6 && move <= 8;
  return String(move % 3) === hazard;
}

export function playerAlias(value: string) {
  const alias = value.normalize('NFKC').trim().replace(/ +/g, ' ');
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]{1,17}$/u.test(alias)) return '';
  return /^(admin|moderator|nauatdev|system|support)$/i.test(alias.replace(/[ _-]/g, ''))
    ? ''
    : alias;
}

export function flip(board: string, cell: number) {
  return [...board]
    .map((bit, i) => {
      const distance =
        Math.abs((i % 3) - (cell % 3)) + Math.abs(Math.floor(i / 3) - Math.floor(cell / 3));
      return distance > 1 ? bit : bit === '1' ? '0' : '1';
    })
    .join('');
}

export function boardFor(game: Game, round: number, pick: (max: number) => number) {
  if (game === 'sprint') {
    const course = sprintCourses[round];
    if (course === undefined) throw new RangeError('Round outside the Sprint course');
    const swap = pick(2);
    return course
      .replace(/x/g, () => (pick(2) ? '0' : '2'))
      .replace(/j/g, swap ? '4' : '3')
      .replace(/s/g, swap ? '3' : '4');
  }
  if (game === 'rush') {
    const side = pick(2) * 2;
    const other = String(2 - side);
    const sideLane = String(side);
    const start = round === 0 ? '1' : sideLane;
    return start === '1' ? '1' + sideLane + '1' : start + '1' + (pick(2) ? other : sideLane);
  }
  if (game === 'echo') {
    let board = '';
    for (let i = 0; i < echoLength(round); i++) {
      const next = pick(9);
      board += String(next) === board.at(-1) ? (next + 1) % 9 : next;
    }
    return board;
  }
  let board = solved;
  const cells = Array.from({ length: 9 }, (_, i) => i);
  for (let i = 0; i < circuitDepth(round); i++) {
    const [cell] = cells.splice(pick(cells.length), 1);
    if (cell === undefined) throw new RangeError('Cell outside the board');
    board = flip(board, cell);
  }
  return board;
}

export type Turn = {
  game: Game;
  board: string;
  round: number;
  score: number;
  lives: number;
  streak: number;
};

export function evaluateTurn(turn: Turn, moves: string) {
  const { game, board, round } = turn;
  let { score, lives, streak } = turn;
  if (round < 0 || round >= rounds || lives < 1 || !/^[0-8]{1,12}$/.test(moves)) return;
  let minimumMs: number;
  if (game === 'rush' || game === 'sprint') {
    const sprint = game === 'sprint';
    const count = sprint ? sprintLength(round) : 3;
    if (board.length !== count || moves.length > count || (!sprint && /[^0-2]/.test(moves))) return;
    for (let i = 0; i < moves.length; i++) {
      if (!lives) return;
      if (sprint ? sprintHit(board.charAt(i), Number(moves[i])) : moves[i] === board[i]) {
        streak = Math.min(4, streak + 1);
        score += 100 * streak;
      } else {
        streak = 0;
        lives--;
      }
    }
    if (lives && moves.length !== count) return;
    minimumMs = (sprint ? sprintMs(round) : gateMs(round)) * moves.length - 200;
  } else if (game === 'echo') {
    if (moves.length !== board.length) return;
    if (moves === board) score += 150 * moves.length;
    else lives--;
    minimumMs = moves.length * noteMs(round);
  } else {
    let state = board;
    for (const move of moves) {
      if (state === solved) return;
      state = flip(state, Number(move));
    }
    if (state === solved) score += 400 + 50 * (circuitLimit - moves.length);
    else if (moves.length === circuitLimit) lives--;
    else return;
    minimumMs = 65 * moves.length;
  }
  return {
    round: round + 1,
    score,
    lives,
    streak,
    minimumMs,
    done: !lives || round + 1 === rounds,
  };
}
