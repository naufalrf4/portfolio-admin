// Rules are shared by the offline simulator and the authoritative Admin scorer.
// A turn is always evaluated against the board selected by the server.
export const games = { rush: 'Packet Rush', echo: 'Echo Grid', circuit: 'Circuit Flip' } as const;
export type Game = keyof typeof games;
export const rounds = 4;
export const runLifetimeMs = 10 * 60 * 1000;
export const circuitLimit = 12;
export const gateMs = (round: number) => 1250 - 135 * round;
export const noteMs = (round: number) => 620 - 40 * round;
export const solved = '111111111';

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
  if (game === 'rush') {
    const side = pick(2) * 2;
    const other = String(2 - side);
    const sideLane = String(side);
    const start = round === 0 ? '1' : sideLane;
    return start === '1' ? '1' + sideLane + '1' : start + '1' + (pick(2) ? other : sideLane);
  }
  if (game === 'echo') {
    let board = '';
    for (let i = 0; i < round + 3; i++) {
      const next = pick(9);
      board += String(next) === board.at(-1) ? (next + 1) % 9 : next;
    }
    return board;
  }
  let board = solved;
  const cells = Array.from({ length: 9 }, (_, i) => i);
  for (let i = 0; i < round + 2; i++) {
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
  if (game === 'rush') {
    if (!/^[0-2]{1,3}$/.test(moves)) return;
    for (let i = 0; i < moves.length; i++) {
      if (!lives) return;
      if (moves[i] === board[i]) {
        streak = Math.min(4, streak + 1);
        score += 100 * streak;
      } else {
        streak = 0;
        lives--;
      }
    }
    if (lives && moves.length !== 3) return;
    minimumMs = gateMs(round) * moves.length - 200;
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
