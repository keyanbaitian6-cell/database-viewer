// 閲覧ページの保存の診断（VIEWER_DAY_STORE.md の次の手順①「読取専用の保存診断」、2026-10-31）。
// iPhoneのSafariにどれだけ保存しているかと、読み込みが最後まで終わったか（落ちていないか）を見る。
// 保存した内容は読み直さず変えない。本体（数十MB）や日別の本文は開かず、件数と、読み込んだときに
// 分かった大きさだけを使う。読み込みの記録は localStorage の小さな1項目（DIAG_KEY）と、実行中の印（RUN_KEY）だけに書く。

export const DIAG_KEY = 'database-viewer-diag';
// 実行中の印（2026-12-23）。実行ごとに1項目で、始めたページが書き、終わったら消す。ほかのタブは localStorage の変更が少し遅れて
// 見えるので、1項目（DIAG_KEY）に全部の実行を入れて読んで書くと、別のタブが古い一覧を書き戻し、終わった実行が復活していた。
const RUN_KEY = 'database-viewer-run:';
const DONE_MS = 60 * 1000;      // 数えた実行の識別を控えておく時間（二重に数えない・書き戻しで消えたことに気づくため）
const SETTLE_MS = 1000;         // 書いた内容がほかのタブに届くのを待つ時間
const SETTLE_TRIES = 3;
const PHASES = {open: '起動時の読み込み', drive: 'Googleドライブの更新', check: '日別キャッシュと本体の照合', calendar: 'カレンダーの日別計算と照合', scores: '日・機種一覧の日別採点と照合', trend: '台の推移の日別計算と照合', nextday: '翌日候補の日別計算と照合', variety: 'バラエティ・イベントの画面の日別計算と照合', answer: '答え合わせ・新規予測の日別計算と照合'};
// 照合（段階B0・B1、2026-11-18）は、記録があるときだけ行を出す（P’s CUBEの閲覧ページなど、照合しないページに出さない）。
const OPTIONAL = new Set(['check', 'calendar', 'scores', 'trend', 'nextday', 'variety', 'answer']);
// このページが使う保存先。ほかの名前（同じ配信元の共有カレンダーなど）は名前だけ数える。
const KNOWN = ['database-viewer', 'database-pscube-viewer', 'database-viewer-parts-v1', 'database-viewer-parts-pending-v1', 'database-viewer-days-v1'];

// 画面の名前（診断の表示用）。メルヘン版（index.html）と P’s CUBE版（pscube/viewer_bootstrap.mjs）は同じ配信元で、この記録を共有する。
const VIEWS = {meruhen: 'メルヘン版', pscube: 'P’s CUBE版'};

// 実行中の印を集める（始めた順）。[own] は「印の項目がある実行」の目印で、DIAG_KEY の中の写しと、前の版が書いた実行を見分ける。
function readRuns(storage) {
  const found = [];
  try {
    for (let i = 0; i < (storage?.length ?? 0); i++) {
      const key = storage.key(i);
      if (!key?.startsWith(RUN_KEY)) continue;
      try {
        const run = JSON.parse(storage.getItem(key));
        if (run && typeof run === 'object') found.push([key.slice(RUN_KEY.length), {...run, own: true}]);
      } catch { /* 壊れた印は使わない */ }
    }
  } catch { /* 読めなくても画面は止めない */ }
  return found.sort(([a, x], [b, y]) => `${x.at} ${a}`.localeCompare(`${y.at} ${b}`));
}

// [log.runs] は、実行中の印と、前の版が書いた実行（印が無い）。DIAG_KEY の中の写しは、書き戻しで古いことがあるので使わない。
function readLog(storage) {
  const log = readSaved(storage);
  log.runs = Object.fromEntries([...Object.entries(log.runs).filter(([, run]) => run && !run.own), ...readRuns(storage)]);
  return log;
}

function readSaved(storage) {
  try {
    const log = JSON.parse(storage?.getItem(DIAG_KEY) || 'null');
    if (log && log.version === 1 && log.phases && typeof log.phases === 'object') {
      if (!log.runs || typeof log.runs !== 'object' || Array.isArray(log.runs)) {
        // 前の版の記録（実行中の欄 running が1つだけ）。書いたページを確かめられないので、次に始めたときに数える。
        log.runs = log.running && typeof log.running === 'object' ? {legacy: {...log.running, page: 'legacy'}} : {};
      }
      return log;
    }
  } catch { /* 壊れた記録は数え直す */ }
  return {version: 1, running: null, runs: {}, phases: {}};
}

function logText(log) {
  // running は、進行中の実行のうちいちばん新しいものの写し（無ければ null）。診断の表示・試験・計測の道具が読む。
  const latest = Object.values(log.runs || {}).filter(run => run && typeof run.at === 'string')
    .sort((a, b) => a.at.localeCompare(b.at)).pop();
  log.running = latest ? {phase: latest.phase, at: latest.at, ...(latest.view ? {view: latest.view} : {})} : null;
  return JSON.stringify(log);
}

function writeLog(storage, log) {
  try { storage?.setItem(DIAG_KEY, logText(log)); } catch { /* 書けなくても画面は止めない */ }
}

function addRun(storage, log, id, run) {
  log.runs[id] = run;
  try { storage?.setItem(RUN_KEY + id, JSON.stringify(run)); log.runs[id] = {...run, own: true}; }
  catch { /* 印を書けないときは、前の版と同じく DIAG_KEY の中だけに残す */ }
}

function dropRun(storage, log, id) {
  delete log.runs[id];
  try { storage?.removeItem(RUN_KEY + id); } catch { /* 消せなくても画面は止めない */ }
}

/** 実行 [id] の結果（最後まで・途中で終わった）を1回だけ数える。もう数えてあれば false。 */
function countOnce(log, id, change) {
  const at = Date.now(), done = Array.isArray(log.done) ? log.done.filter(item => Array.isArray(item) && at - item[1] < DONE_MS) : [];
  if (done.some(([name]) => name === id)) return false;
  change(log);
  log.done = [...done, [id, at]];
  return true;
}

// 書いた内容がほかのタブに届くころに読み直し、別のタブの書き戻しで消えていたら数え直す（2026-12-23）。[after] は確かめ終わってから。
function settleLater(storage, changes, settle, after) {
  let tries = SETTLE_TRIES;
  const since = Date.now();
  const check = () => {
    let lost = false;
    try {
      const log = readLog(storage);
      // 画面が裏に回って止まっていた（控えが消えているかもしれない）ときは、二重に数えないよう数え直さない。
      if (Date.now() - since < DONE_MS / 2) for (const [id, change] of changes) if (countOnce(log, id, change)) lost = true;
      if (lost || logText(log) !== storage?.getItem(DIAG_KEY)) writeLog(storage, log);
    } catch { /* 確かめられなくても画面は止めない */ }
    if (lost && --tries > 0) setTimeout(check, settle); else after?.();
  };
  setTimeout(check, settle);
}

function phaseOf(log, phase) {
  return log.phases[phase] ??= {count: 0, unfinished: 0, last_ms: null, max_ms: null, last_at: null, last_unfinished_at: null};
}

// 実行の識別（2026-12-15）。それまでは実行中の欄（running）が1つだけで、別のタブ（同じ版の2つ目・メルヘン版とP’s CUBE版）を
// 開くだけで、進行中の更新を「途中で終わった」に数え、正常に終わったあとも自動更新を6時間止めていた。
// ・このページ（タブ）を開くたびの識別 PAGE_ID と、その中の通し番号で、実行（run）ごとに記録する（log.runs）。終わりは同じ実行を消す。
// ・実行の記録は、実行ごとの項目（RUN_KEY）に書く。終わりはその項目を消し、ほかのタブに届くまで（SETTLE_MS）ロックを持ち続ける（2026-12-23）。
// ・実行の間は、その実行の名前の Web Locks を持つ。ページが閉じる・落ちると、ブラウザーが自動で手放す。別のページの実行は、
//   その名前のロックが持たれている間は進行中として数えず、持たれていなければ途中で終わったとして数える。
// ・Web Locks の無いブラウザーでは、別のページの実行も今までどおり途中で終わったとして数える（自動更新を止める保険を弱めない）。
const LOCK_PREFIX = 'database-viewer-run:';
const newId = () => globalThis.crypto?.randomUUID?.() || (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
export const PAGE_ID = newId();
let sequence = 0;
const ownRuns = new Map();      // `${page}|${phase}` → このページで進行中の実行の識別
const releases = new Map();     // 実行の識別 → ロックを手放す関数

// 途中で終わった実行を数え、止める印を残す。[again] は数え直し（そのあとに同じ区切りが最後まで終わっていたら、印は付け直さない）。
function leftOver(log, run, again = false) {
  if (!run || !Object.hasOwn(PHASES, run.phase)) return;
  const left = phaseOf(log, run.phase);
  left.unfinished++;
  left.last_unfinished_at = run.at;
  left.last_unfinished_view = typeof run.view === 'string' ? run.view : null;
  if (again && Date.parse(left.last_at) > Date.parse(run.at)) return;
  // Googleドライブの更新の最中に終わっていたら、しばらく起動時の自動更新を止める印を残す（driveHold）。
  if (run.phase === 'drive') log.drive_halt = {at: run.at};
  // 照合の最中に終わっていたら、しばらく照合だけを止める（checkHold。Googleの更新は止めない）。
  if (run.phase === 'check') log.check_halt = {at: run.at};
  // カレンダーの照合（段階B1）の最中に終わっていたら、そちらも同じく24時間止める（calendarHold）。
  if (run.phase === 'calendar') log.calendar_halt = {at: run.at};
  // 日・機種一覧の採点の照合（段階B2）も同じ（scoresHold）。
  if (run.phase === 'scores') log.scores_halt = {at: run.at};
  // 台の推移の照合（段階B3）も同じ（trendHold）。
  if (run.phase === 'trend') log.trend_halt = {at: run.at};
  // 翌日候補・★の照合（段階B4）も同じ（nextDayHold）。
  if (run.phase === 'nextday') log.nextday_halt = {at: run.at};
  // バラエティ・イベントの画面の照合（段階B5）も同じ（varietyHold）。
  if (run.phase === 'variety') log.variety_halt = {at: run.at};
  // 答え合わせの照合（段階B6の1つ目）も同じ（answerHold）。
  if (run.phase === 'answer') log.answer_halt = {at: run.at};
}

async function heldLockNames(locks) {
  if (!locks?.query) return null;
  try {
    const state = await locks.query();
    return new Set((state?.held || []).map(lock => lock.name));
  } catch { return null; }
}

// 実行の名前のロックを取る（名前は実行ごとに違うので、すぐ取れる）。取れたら手放す関数、取れなければ null。
function acquireLock(locks, name) {
  if (!locks?.request) return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      locks.request(name, {ifAvailable: true}, lock => {
        if (!lock) { resolve(null); return undefined; }
        return new Promise(release => resolve(release));
      }).catch(() => resolve(null));
    } catch { resolve(null); }
  });
}

/**
 * 重い読み込みの前に呼ぶ（Promise。待ってから読み込みを始める）。前の読み込みが終わっていなければ（ページが落ちた・閉じた）、
 * それを数えてから始める。別のタブ・別の版の画面で進行中の読み込みは数えない（Web Locks で確かめる）。
 * [view] は画面（meruhen・pscube）。[locks]・[page]・[settle] は試験用。
 */
export async function phaseStarted(phase, {storage = globalThis.localStorage, now = () => new Date(),
  locks = globalThis.navigator?.locks, page = PAGE_ID, view = null, settle = SETTLE_MS} = {}) {
  if (!Object.hasOwn(PHASES, phase)) return;
  const id = `${page}:${++sequence}`;
  // 記録より先にロックを取る（ほかのタブが、記録はあるのにロックが無い瞬間を見て、途中で終わったと数えないように）。
  const release = await acquireLock(locks, LOCK_PREFIX + id);
  if (release) releases.set(id, release);
  // ロックの一覧を取ってから記録を読むまでの間に、ほかのタブが新しい区切りを始めることがある（ロックを取ってから記録を
  // 書くので、一覧には無いが記録にはある）。一覧を取り始めた時刻より後に始まった実行は、生きているか判断できないので
  // 数えない（2026-12-17、2タブの画面試験で、始まったばかりの別タブの更新を途中に数えて6時間止めた）。
  const queriedAt = release ? now().getTime() : null;
  const alive = release ? await heldLockNames(locks) : null;
  const key = `${page}|${phase}`;
  const log = readLog(storage);
  const left = [];
  const count = (other, run) => {
    const name = run?.own ? other : `${other}:${run?.at}`;   // 前の版の実行は識別が同じことがあるので、始めた時刻を添える
    countOnce(log, name, l => leftOver(l, run));
    left.push([name, l => leftOver(l, run, true)]);
    dropRun(storage, log, other);
  };
  // このページで同じ区切りを始め直す（前の実行が終わっていない）なら、前の実行は数える。
  const previous = ownRuns.get(key);
  if (previous && log.runs[previous]) count(previous, log.runs[previous]);
  ownRuns.delete(key);
  for (const [other, run] of Object.entries(log.runs)) {
    // このページのほかの区切り：区切りは順に行うので、始まった区切りより前のものは終わっていない（数える）。
    if (run?.page === page) { count(other, run); ownRuns.delete(`${page}|${run.phase}`); continue; }
    if (alive && alive.has(LOCK_PREFIX + other)) continue;  // 別のタブ・別の版の画面で進行中
    if (alive && Date.parse(run?.at) >= queriedAt) continue;  // 一覧を取ったあとに始まった（進行中）
    count(other, run);
  }
  addRun(storage, log, id, {phase, at: now().toISOString(), page, ...(typeof view === 'string' ? {view} : {})});
  ownRuns.set(key, id);
  writeLog(storage, log);
  if (left.length) settleLater(storage, left, settle);
}

// 前回のGoogleドライブの更新が途中で終わっていたら、そこからこの時間は起動時の自動更新をしない
// （2026-11-18：更新のたびにSafariが落ちて、ページが開けなくなった。手動の更新ボタンはいつでも使える）。
export const DRIVE_HOLD_MS = 6 * 60 * 60 * 1000;

/** 起動時の自動更新を止めている間は、止めている期限（ISO）。止めていなければ null。 */
export function driveHold({storage = globalThis.localStorage, now = () => new Date()} = {}) {
  return holdUntil(readLog(storage).drive_halt, DRIVE_HOLD_MS, now);
}

function holdUntil(mark, span, now) {
  const started = Date.parse(mark?.at);
  if (!Number.isFinite(started)) return null;
  const elapsed = now().getTime() - started;
  // 時計が大きく戻っていたときは、印を信じて止め続けない。
  return elapsed < span && elapsed > -span ? new Date(started + span).toISOString() : null;
}

// 前回の照合が途中で終わっていたら、そこからこの時間は照合をしない（照合で落ち続けないように。表示・更新には関係しない）。
export const CHECK_HOLD_MS = 24 * 60 * 60 * 1000;

/** 照合を止めている間は、止めている期限（ISO）。止めていなければ null。 */
export function checkHold({storage = globalThis.localStorage, now = () => new Date()} = {}) {
  return holdUntil(readLog(storage).check_halt, CHECK_HOLD_MS, now);
}

/** 照合の結果（compareViewerHistory の戻り値、または {status: 'error', message}）を控える。前の結果は置き換える。 */
export function recordCheck(result, {storage = globalThis.localStorage, now = () => new Date()} = {}) {
  const log = readLog(storage);
  const pick = ({status, bodyDays, bodyRecords, bodySkipped, cacheDays, cacheRecords, mismatchedDays, examples, message}) =>
    ({status, bodyDays, bodyRecords, bodySkipped, cacheDays, cacheRecords, mismatchedDays, examples, message});
  log.check = {...pick(result || {status: 'error'}), at: now().toISOString()};
  writeLog(storage, log);
}

// カレンダーの照合（段階B1）も、途中で終わっていたらこの時間は止める（落ち続けないように。表示・更新には関係しない）。
export const CALENDAR_HOLD_MS = 24 * 60 * 60 * 1000;

/** カレンダーの照合を止めている間は、止めている期限（ISO）。止めていなければ null。 */
export function calendarHold({storage = globalThis.localStorage, now = () => new Date()} = {}) {
  return holdUntil(readLog(storage).calendar_halt, CALENDAR_HOLD_MS, now);
}

/** カレンダーの日別計算の照合結果（{status, days, records, cells, mismatched, examples, message}）を控える。前の結果は置き換える。 */
export function recordCalendar(result, {storage = globalThis.localStorage, now = () => new Date()} = {}) {
  const log = readLog(storage);
  const pick = ({status, days, records, cells, mismatched, examples, message, switched}) =>
    ({status, days, records, cells, mismatched, examples, message, switched: switched === true || undefined});
  log.calendar = {...pick(result || {status: 'error'}), at: now().toISOString()};
  writeLog(storage, log);
}

// 日・機種一覧の採点の照合（段階B2）も、途中で終わっていたらこの時間は止める。
export const SCORES_HOLD_MS = 24 * 60 * 60 * 1000;

/** 日・機種一覧の採点の照合を止めている間は、止めている期限（ISO）。止めていなければ null。 */
export function scoresHold({storage = globalThis.localStorage, now = () => new Date()} = {}) {
  return holdUntil(readLog(storage).scores_halt, SCORES_HOLD_MS, now);
}

/** 日・機種一覧の採点の照合結果（{status, days, records, racks, mismatched, examples, message}）を控える。前の結果は置き換える。 */
export function recordScores(result, {storage = globalThis.localStorage, now = () => new Date()} = {}) {
  const log = readLog(storage);
  const pick = ({status, days, records, store, targets, racks, mismatched, examples, message}) =>
    ({status, days, records, store, targets: Array.isArray(targets) ? targets.slice(0, 10) : undefined, racks, mismatched, examples, message});
  log.scores = {...pick(result || {status: 'error'}), at: now().toISOString()};
  writeLog(storage, log);
}

// 台の推移の照合（段階B3）も、途中で終わっていたらこの時間は止める。
export const TREND_HOLD_MS = 24 * 60 * 60 * 1000;

/** 台の推移の照合を止めている間は、止めている期限（ISO）。止めていなければ null。 */
export function trendHold({storage = globalThis.localStorage, now = () => new Date()} = {}) {
  return holdUntil(readLog(storage).trend_halt, TREND_HOLD_MS, now);
}

/** 台の推移の照合結果（{status, days, records, store, day, racks, entries, mismatched, examples, message}）を控える。前の結果は置き換える。 */
export function recordTrend(result, {storage = globalThis.localStorage, now = () => new Date()} = {}) {
  const log = readLog(storage);
  const pick = ({status, days, records, store, day, racks, entries, mismatched, examples, message}) =>
    ({status, days, records, store, day, racks, entries, mismatched, examples, message});
  log.trend = {...pick(result || {status: 'error'}), at: now().toISOString()};
  writeLog(storage, log);
}

// 翌日候補・★の照合（段階B4）も、途中で終わっていたらこの時間は止める。
export const NEXTDAY_HOLD_MS = 24 * 60 * 60 * 1000;

/** 翌日候補・★の照合を止めている間は、止めている期限（ISO）。止めていなければ null。 */
export function nextDayHold({storage = globalThis.localStorage, now = () => new Date()} = {}) {
  return holdUntil(readLog(storage).nextday_halt, NEXTDAY_HOLD_MS, now);
}

/** 翌日候補・★の照合結果（{status, days, records, store, targets, candidates, focus, mismatched, examples, message}）を控える。前の結果は置き換える。 */
export function recordNextDay(result, {storage = globalThis.localStorage, now = () => new Date()} = {}) {
  const log = readLog(storage);
  const pick = ({status, days, records, store, targets, candidates, focus, mismatched, examples, message}) =>
    ({status, days, records, store, targets: Array.isArray(targets) ? targets.slice(0, 10) : undefined, candidates, focus, mismatched, examples, message});
  log.nextday = {...pick(result || {status: 'error'}), at: now().toISOString()};
  writeLog(storage, log);
}

// バラエティ・イベントの画面の照合（段階B5）も、途中で終わっていたらこの時間は止める。
export const VARIETY_HOLD_MS = 24 * 60 * 60 * 1000;

/** バラエティ・イベントの画面の照合を止めている間は、止めている期限（ISO）。止めていなければ null。 */
export function varietyHold({storage = globalThis.localStorage, now = () => new Date()} = {}) {
  return holdUntil(readLog(storage).variety_halt, VARIETY_HOLD_MS, now);
}

/** バラエティ・イベントの画面の照合結果（{status, days, records, store, targets, summary_days, idle, week, rainbow, recommend, mismatched, examples, message}）を控える。前の結果は置き換える。 */
export function recordVariety(result, {storage = globalThis.localStorage, now = () => new Date()} = {}) {
  const log = readLog(storage);
  const pick = ({status, days, records, store, targets, summary_days, idle, week, rainbow, recommend, mismatched, examples, message}) =>
    ({status, days, records, store, targets: Array.isArray(targets) ? targets.slice(0, 10) : undefined, summary_days, idle, week, rainbow, recommend, mismatched, examples, message});
  log.variety = {...pick(result || {status: 'error'}), at: now().toISOString()};
  writeLog(storage, log);
}

// 答え合わせ・新規予測の照合（段階B6、2026-12-17）も、途中で終わっていたらこの時間は止める。
export const ANSWER_HOLD_MS = 24 * 60 * 60 * 1000;

/** 答え合わせの照合を止めている間は、止めている期限（ISO）。止めていなければ null。 */
export function answerHold({storage = globalThis.localStorage, now = () => new Date()} = {}) {
  return holdUntil(readLog(storage).answer_halt, ANSWER_HOLD_MS, now);
}

/** 答え合わせ・新規予測の照合結果（{status, days, records, store, targets, answer_days, candidates, exploratory, mismatched, examples, message}）を控える。前の結果は置き換える。 */
export function recordAnswer(result, {storage = globalThis.localStorage, now = () => new Date()} = {}) {
  const log = readLog(storage);
  const pick = ({status, days, records, store, targets, answer_days, candidates, exploratory, mismatched, examples, message}) =>
    ({status, days, records, store, targets: Array.isArray(targets) ? targets.slice(0, 10) : undefined, answer_days, candidates, exploratory, mismatched, examples, message});
  log.answer = {...pick(result || {status: 'error'}), at: now().toISOString()};
  writeLog(storage, log);
}

/**
 * 本体の保存に失敗したときの手がかり（2026-11-18）。回数と、最後の1回の種類だけを控える（保存した内容は控えない）。
 * stage：open（保存先を開けない）／write（書き込み）、event：error／abort（中断）、name・message：保存先が返したエラー
 * （エラーが無い中断は、閲覧ページの決まった文言）、chars：保存しようとした大きさ（文字数）、hidden：そのとき画面が裏だったか。
 */
export function recordSaveFailure(info, {storage = globalThis.localStorage, now = () => new Date()} = {}) {
  const log = readLog(storage);
  const text = v => typeof v === 'string' ? v.slice(0, 200) : null;
  const prev = log.save_fail && Number.isFinite(log.save_fail.count) ? log.save_fail.count : 0;
  log.save_fail = {count: prev + 1, at: now().toISOString(), stage: text(info?.stage), event: text(info?.event), name: text(info?.name),
    message: text(info?.message), chars: Number.isFinite(info?.chars) ? info.chars : null, hidden: info?.hidden === true};
  writeLog(storage, log);
}

/**
 * 読み込みが終わったら（成功・失敗どちらでも）呼ぶ。このページで始めた同じ区切りの実行を終える（別のタブの実行には触らない）。
 * 始めていない区切り・別のタブが途中で終わったと数えた実行は数えない。[page]・[settle] は試験用。
 */
export function phaseFinished(phase, {storage = globalThis.localStorage, now = () => new Date(), page = PAGE_ID, settle = SETTLE_MS} = {}) {
  const key = `${page}|${phase}`, id = ownRuns.get(key);
  if (!id) return;
  ownRuns.delete(key);
  const release = releases.get(id);
  releases.delete(id);
  // 記録を消し、それがほかのタブに届いてからロックを手放す（ほかのタブが、記録が残りロックが無い瞬間を見ないように）。
  const change = finishRun(phase, id, storage, now);
  if (change) settleLater(storage, [[id, change]], settle, release); else release?.();
}

function finishRun(phase, id, storage, now) {
  const log = readLog(storage);
  const run = log.runs[id];
  if (!run) return null;
  dropRun(storage, log, id);
  const end = now(), ms = Math.max(0, end - Date.parse(run.at));
  const change = l => finished(l, phase, end, ms);
  countOnce(log, id, change);
  writeLog(storage, log);
  return change;
}

function finished(log, phase, end, ms) {
  const p = phaseOf(log, phase);
  p.count++;
  p.last_ms = Number.isFinite(ms) ? ms : null;
  p.max_ms = p.last_ms == null ? p.max_ms : Math.max(p.max_ms ?? 0, p.last_ms);
  p.last_at = end.toISOString();
  if (phase === 'drive') delete log.drive_halt; // 最後まで終わった（成功も、通信の失敗も）ので、自動更新を止める印は消す。
  if (phase === 'check') delete log.check_halt;
  if (phase === 'calendar') delete log.calendar_halt;
  if (phase === 'scores') delete log.scores_halt;
  if (phase === 'trend') delete log.trend_halt;
  if (phase === 'nextday') delete log.nextday_halt;
  if (phase === 'variety') delete log.variety_halt;
  if (phase === 'answer') delete log.answer_halt;
}

// 既にある保存先だけを、版を指定せずに開く（無い保存先を開くと空のまま作られ、ページが正しく作り直せなくなる）。
function openExisting(idb, name) {
  return new Promise((resolve, reject) => {
    const request = idb.open(name);
    request.onupgradeneeded = () => request.transaction.abort();  // 一覧のあとに消えていたら作らない
    request.onerror = () => reject(request.error || new Error('open'));
    request.onblocked = () => reject(new Error('blocked'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();  // ページ本体の版上げを待たせない
      resolve(db);
    };
  });
}

function ask(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function inspectDatabase(idb, name) {
  const db = await openExisting(idb, name);
  try {
    const result = {stores: {}};
    for (const store of [...db.objectStoreNames]) {
      // 要求は同じトランザクションで先にすべて出してから待つ（待つ間に古いSafariでトランザクションが閉じないように）。
      const tx = db.transaction(store, 'readonly'), objects = tx.objectStore(store);
      const kv = name === 'database-viewer' && store === 'kv';
      // 🌈の印は本体と別の小さな文字列（RAINBOW.md）。本体 'data' は開かない。
      const [total, keys, marks] = await Promise.all([ask(objects.count()),
        kv ? ask(objects.getAllKeys()) : null, kv ? ask(objects.get('rainbow_marks')) : null]);
      result.stores[store] = total;
      if (kv) {
        result.keys = keys.map(String).sort();
        if (typeof marks === 'string') {
          result.marks_chars = marks.length;
          try { const list = JSON.parse(marks); result.marks = Array.isArray(list) ? list.length : null; } catch { result.marks = null; }
        }
      }
    }
    return result;
  } finally { db.close(); }
}

/** 保存の状態を集める。[loaded] はこのページが本体を読み込んだ・保存したときに分かった文字数。 */
export async function collectStorageReport({idb = globalThis.indexedDB, nav = globalThis.navigator,
  storage = globalThis.localStorage, loaded = null} = {}) {
  const report = {estimate: null, persisted: null, databases: null, others: null, inspected: {}, failed: [], loaded, log: readLog(storage), local_chars: null};
  try {
    if (nav?.storage?.estimate) {
      const e = await nav.storage.estimate();
      report.estimate = {usage: Number.isFinite(e?.usage) ? e.usage : null, quota: Number.isFinite(e?.quota) ? e.quota : null};
    }
  } catch { report.failed.push('estimate'); }
  try { if (nav?.storage?.persisted) report.persisted = await nav.storage.persisted(); } catch { report.failed.push('persisted'); }
  let names = null;
  try { if (idb?.databases) names = (await idb.databases()).map(d => d.name).filter(n => typeof n === 'string'); } catch { report.failed.push('databases'); }
  if (names) {
    report.databases = KNOWN.filter(n => names.includes(n));
    report.others = names.filter(n => !KNOWN.includes(n)).sort();
    for (const name of report.databases) {
      try { report.inspected[name] = await inspectDatabase(idb, name); } catch { report.failed.push(name); }
    }
  }
  try {
    let chars = 0;
    for (let i = 0; i < storage.length; i++) { const k = storage.key(i); chars += k.length + (storage.getItem(k) || '').length; }
    report.local_chars = chars;
  } catch { report.failed.push('localStorage'); }
  return report;
}

const mb = n => `約${(n / 1048576).toLocaleString('ja-JP', {minimumFractionDigits: 1, maximumFractionDigits: 1})}MB`;
const count = n => Number(n).toLocaleString('ja-JP');
const seconds = ms => `${(ms / 1000).toLocaleString('ja-JP', {maximumFractionDigits: 1})}秒`;
const when = s => Number.isFinite(Date.parse(s)) ? new Date(s).toLocaleString('ja-JP') : '不明';

const short = day => typeof day === 'string' ? day.slice(5).replace('-', '/') : '?';
const STORE_NAMES = {nagamachiminami: '長町南', saiwaichou: '幸町', vegasnakakecho: 'ベガス名掛丁'};
function checkLine(c) {
  const at = `（${when(c.at)}）`;
  if (c.status === 'match') return `日別キャッシュと本体：一致（${count(c.bodyDays)}日・${count(c.bodyRecords)}件）${at}`;
  if (c.status === 'mismatch') {
    const ex = (c.examples || []).map(e => `${short(e.day)} 本体${count(e.body)}件・キャッシュ${count(e.cache)}件`).join('、');
    return `日別キャッシュと本体：一致しない日 ${count(c.mismatchedDays)}日（本体${count(c.bodyDays)}日・${count(c.bodyRecords)}件／キャッシュ${count(c.cacheDays)}日・${count(c.cacheRecords)}件。例：${ex}）${at}`;
  }
  if (c.status === 'no-cache') return `日別キャッシュと本体：日別キャッシュが無いので照合していません${at}`;
  if (c.status === 'no-body') return `日別キャッシュと本体：本体が無いので照合していません${at}`;
  return `日別キャッシュと本体：照合できませんでした（${c.message || c.status}）${at}`;
}

function calendarLine(c) {
  const at = `（${when(c.at)}）`;
  if (c.status === 'match') return `カレンダーの日別計算：一致（${count(c.days)}日・${count(c.cells)}マス）${c.switched ? '・カレンダーはこの表で表示' : ''}${at}`;
  if (c.status === 'mismatch') {
    const ex = (c.examples || []).map(e => `${e.store} ${short(e.day)} 今の計算${e.old}・日別${e.next}`).join('、');
    return `カレンダーの日別計算：一致しないマス ${count(c.mismatched)}件（${count(c.days)}日・${count(c.cells)}マス。例：${ex}）${at}`;
  }
  if (c.status === 'no-cache') return `カレンダーの日別計算：日別キャッシュが無いので照合していません${at}`;
  return `カレンダーの日別計算：照合できませんでした（${c.message || c.status}）${at}`;
}

function scoresLine(c) {
  const at = `（${when(c.at)}）`;
  const on = (c.store ? `${STORE_NAMES[c.store] || c.store}・` : '')
    + (Array.isArray(c.targets) && c.targets.length ? `${c.targets.map(short).join('・')}の${count(c.targets.length)}日` : `${count(c.days)}日`);
  if (c.status === 'match') return `日・機種一覧の日別採点：一致（${on}・${count(c.racks)}台）${at}`;
  if (c.status === 'mismatch') {
    const ex = (c.examples || []).map(e => `${e.store} ${short(e.day)} ${e.machine} ${e.rack}番 今の計算［${e.old}］・日別［${e.next}］`).join('、');
    return `日・機種一覧の日別採点：一致しない台 ${count(c.mismatched)}件（${on}・${count(c.racks)}台。例：${ex}）${at}`;
  }
  if (c.status === 'no-cache') return `日・機種一覧の日別採点：日別キャッシュが無いので照合していません${at}`;
  return `日・機種一覧の日別採点：照合できませんでした（${c.message || c.status}）${at}`;
}

function trendLine(c) {
  const at = `（${when(c.at)}）`;
  const on = `${c.store ? `${STORE_NAMES[c.store] || c.store}・` : ''}${c.day ? `${short(c.day)}・` : ''}${count(c.racks)}台`;
  if (c.status === 'match') return `台の推移の日別計算：一致（${on}・${count(c.entries)}行）${at}`;
  if (c.status === 'mismatch') {
    const ex = (c.examples || []).map(e => `${e.store} ${short(e.day)} ${e.machine} ${e.rack}番 今の計算［${e.old}］・日別［${e.next}］`).join('、');
    return `台の推移の日別計算：一致しない台 ${count(c.mismatched)}件（${on}。例：${ex}）${at}`;
  }
  if (c.status === 'no-cache') return `台の推移の日別計算：日別キャッシュが無いので照合していません${at}`;
  return `台の推移の日別計算：照合できませんでした（${c.message || c.status}）${at}`;
}

function nextDayLine(c) {
  const at = `（${when(c.at)}）`;
  const on = (c.store ? `${STORE_NAMES[c.store] || c.store}・` : '')
    + (Array.isArray(c.targets) && c.targets.length ? `${c.targets.map(short).join('・')}の${count(c.targets.length)}日` : `${count(c.days)}日`);
  // 本番のB4照合は負荷を抑えるため比較元も30／60日の窓で切る（全期間との一致は単体試験で検証）。診断表示にも明記する（2026-12-02）。
  if (c.status === 'match') return `翌日候補・★の日別計算（窓内の比較）：一致（${on}・候補${count(c.candidates)}台・★${count(c.focus)}台）${at}`;
  if (c.status === 'mismatch') {
    const ex = (c.examples || []).map(e => `${e.store} ${short(e.day)} ${e.what} 今の計算［${e.old}］・日別［${e.next}］`).join('、');
    return `翌日候補・★の日別計算（窓内の比較）：一致しない ${count(c.mismatched)}件（${on}。例：${ex}）${at}`;
  }
  if (c.status === 'no-cache') return `翌日候補・★の日別計算（窓内の比較）：日別キャッシュが無いので照合していません${at}`;
  return `翌日候補・★の日別計算（窓内の比較）：照合できませんでした（${c.message || c.status}）${at}`;
}

function varietyLine(c) {
  const at = `（${when(c.at)}）`;
  const on = (c.store ? `${STORE_NAMES[c.store] || c.store}・` : '')
    + (Array.isArray(c.targets) && c.targets.length ? `${c.targets.map(short).join('・')}の${count(c.targets.length)}日` : `${count(c.days)}日`);
  const what = [`全${count(c.summary_days)}日の集計`, `入替・低稼働${count(c.idle)}台`];
  if (c.store === 'saiwaichou') what.push(`🌈の週表${count(c.week)}台`, `本日の🌈${count(c.rainbow)}台`);
  if (c.store === 'nagamachiminami') what.push(`4大おすすめ${count(c.recommend)}機種`);
  if (c.status === 'match') return `バラエティ・イベントの画面の日別計算：一致（${on}・${what.join('・')}）${at}`;
  if (c.status === 'mismatch') {
    const ex = (c.examples || []).map(e => `${e.store} ${short(e.day)} ${e.what} 今の計算［${e.old}］・日別［${e.next}］`).join('、');
    return `バラエティ・イベントの画面の日別計算：一致しない ${count(c.mismatched)}件（${on}。例：${ex}）${at}`;
  }
  if (c.status === 'no-cache') return `バラエティ・イベントの画面の日別計算：日別キャッシュが無いので照合していません${at}`;
  return `バラエティ・イベントの画面の日別計算：照合できませんでした（${c.message || c.status}）${at}`;
}

function answerLine(c) {
  const at = `（${when(c.at)}）`;
  const on = (c.store ? `${STORE_NAMES[c.store] || c.store}・` : '')
    + (Array.isArray(c.targets) && c.targets.length ? `${c.targets.map(short).join('・')}の${count(c.targets.length)}日` : `${count(c.days)}日`);
  // 翌日候補（B4）と同じく、比較元も本体の窓（その日と前61暦日）で切る（全期間との一致は単体試験で検証）。
  if (c.status === 'match') return `答え合わせ・新規予測の日別計算（窓内の比較）：一致（${on}・答え合わせ${count(c.answer_days)}日・候補${count(c.candidates)}台・新規予測${count(c.exploratory)}台）${at}`;
  if (c.status === 'mismatch') {
    const ex = (c.examples || []).map(e => `${e.store} ${short(e.day)} ${e.what} 今の計算［${e.old}］・日別［${e.next}］`).join('、');
    return `答え合わせ・新規予測の日別計算（窓内の比較）：一致しない ${count(c.mismatched)}件（${on}。例：${ex}）${at}`;
  }
  if (c.status === 'no-cache') return `答え合わせ・新規予測の日別計算（窓内の比較）：日別キャッシュが無いので照合していません${at}`;
  return `答え合わせ・新規予測の日別計算（窓内の比較）：照合できませんでした（${c.message || c.status}）${at}`;
}

/** 画面（「更新・差枚の取得状況」）に出す行。 */
export function storageReportLines(report) {
  const lines = ['この端末の保存（診断）：保存した内容は読み直さず、変えていません。'];
  const e = report.estimate;
  lines.push(e?.usage != null
    ? `保存領域：${mb(e.usage)}を使用${e.quota != null ? `／上限の目安 ${mb(e.quota)}` : ''}（同じ配信元の共有カレンダーを含む、ブラウザが示す目安）`
    : '保存領域の使用量：このブラウザでは確認できません');
  if (report.persisted != null) lines.push(`保存の保護（自動で消されにくい設定）：${report.persisted ? 'あり' : 'なし'}`);
  const l = report.loaded;
  lines.push(l?.chars != null
    ? `本体（前に読み込んだ内容${l.source === 'pscube' ? '・P’s CUBE' : ''}）：${mb(l.chars)}（${count(l.chars)}文字、このページで読み込んだときの大きさ）`
    : '本体の大きさ：このページではまだ読み込んでいません');
  if (!report.databases) {
    lines.push('保存先の一覧：このブラウザでは確認できません（開くと空の保存先を作ってしまうため、開いていません）');
  } else {
    const at = name => report.inspected[name];
    const viewer = at('database-viewer');
    if (viewer) {
      // 段階B7（VIEWER_DAY_STORE.md）：外枠（window_meta）があれば、日別キャッシュから直近の日だけを読んで開いている。
      lines.push(`本体の保存先：${viewer.keys?.includes('data') ? 'メルヘンの本体あり' : 'メルヘンの本体なし'}`
        + `${viewer.keys?.includes('window_meta') ? '・日別読み込み（日別キャッシュから直近92日を読んで開く。本体は読まない）' : ''}`
        + `${viewer.marks != null ? `・🌈の印（本体と別）${count(viewer.marks)}件（${count(viewer.marks_chars)}文字）` : '・本体と別の🌈の印なし'}`);
    } else lines.push(report.failed.includes('database-viewer') ? '本体の保存先：確認できませんでした' : '本体の保存先：まだありません');
    const pscube = at('database-pscube-viewer');
    if (pscube) lines.push(`P’s CUBEの保存先：${count(Object.values(pscube.stores).reduce((a, b) => a + b, 0))}項目`);
    const parts = at('database-viewer-parts-v1');
    lines.push(parts
      ? `日別キャッシュ（Googleの部品）：${count(parts.stores['history-days'] ?? 0)}日分（接続先${count(parts.stores['history-heads'] ?? 0)}件・旧形式${count(parts.stores.snapshots ?? 0)}件）`
      : `日別キャッシュ（Googleの部品）：${report.failed.includes('database-viewer-parts-v1') ? '確認できませんでした' : 'なし'}`);
    // 読みかけの部品（2026-11-17）：読み込みが途中で失敗したとき、次に続きから読むための一時置き場。そろったら消える。
    const pending = at('database-viewer-parts-pending-v1');
    if (pending || report.failed.includes('database-viewer-parts-pending-v1')) {
      lines.push(`読みかけの部品（続きから読む分、そろったら消えます）：${pending ? `${count(pending.stores.parts ?? 0)}件` : '確認できませんでした'}`);
    }
    const days = at('database-viewer-days-v1');
    lines.push(days
      ? `新しい日別保存：索引${count(days.stores.heads ?? 0)}件・本文${count(days.stores.bodies ?? 0)}件`
      : `新しい日別保存：${report.failed.includes('database-viewer-days-v1') ? '確認できませんでした' : 'まだ使っていません'}`);
    if (report.others.length) lines.push(`同じ配信元のほかの保存先：${report.others.join('・')}`);
  }
  if (report.local_chars != null) lines.push(`小さな設定の保存（localStorage）：${count(report.local_chars)}文字`);
  for (const [phase, label] of Object.entries(PHASES)) {
    const p = report.log.phases[phase];
    if (!p && OPTIONAL.has(phase)) continue;
    if (!p) { lines.push(`${label}：まだ記録がありません`); continue; }
    lines.push(`${label}：最後まで終わった${count(p.count)}回`
      + `${p.last_ms != null ? `・前回${seconds(p.last_ms)}` : ''}${p.max_ms != null ? `・最長${seconds(p.max_ms)}` : ''}`
      + `・途中で終わった${count(p.unfinished)}回${p.unfinished ? `（最後：${when(p.last_unfinished_at)}に${VIEWS[p.last_unfinished_view] ? `${VIEWS[p.last_unfinished_view]}で` : ''}始めた分）` : ''}`);
  }
  const c = report.log.check;
  if (c) lines.push(checkLine(c));
  const cal = report.log.calendar;
  if (cal) lines.push(calendarLine(cal));
  const sc = report.log.scores;
  if (sc) lines.push(scoresLine(sc));
  const tr = report.log.trend;
  if (tr) lines.push(trendLine(tr));
  const nd = report.log.nextday;
  if (nd) lines.push(nextDayLine(nd));
  const va = report.log.variety;
  if (va) lines.push(varietyLine(va));
  const an = report.log.answer;
  if (an) lines.push(answerLine(an));
  const f = report.log.save_fail;
  if (f) {
    const where = f.stage === 'open' ? '保存先を開けない' : f.event === 'abort' ? '書き込みの途中で中断' : '書き込みのエラー';
    lines.push(`端末への保存の失敗：${count(f.count)}回（最後：${when(f.at)}・${where}・${f.name || '名前なし'}`
      + `${f.message ? `「${f.message}」` : ''}${f.chars != null ? `・${count(f.chars)}文字` : ''}・画面は${f.hidden ? '裏' : '表'}）`);
  }
  // 実行中の読み込み（このタブ・別のタブ・別の版の画面）。途中でページが終わった分は、次に読み込みを始めたときに数える。
  const running = (report.log.runs ? Object.values(report.log.runs) : [report.log.running])
    .filter(run => run && Object.hasOwn(PHASES, run.phase));
  for (const run of running.sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    lines.push(`いま${PHASES[run.phase]}の途中です（${when(run.at)}から${VIEWS[run.view] ? `・${VIEWS[run.view]}` : ''}）`);
  }
  lines.push('「途中で終わった」は、読み込みの途中でページが終わったこと（Safariが落ちた・ページを閉じた・Safariが裏のページを片付けた）を、次に開いたときに数えたものです。時間は裏に回っていた間も含みます。メモリの使用量はSafariでは測れません。');
  return lines;
}
