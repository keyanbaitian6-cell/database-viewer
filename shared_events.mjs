// 共有カレンダー（EVENT_CALENDAR.md、2026-10-08）：Apps Script（tool/viewer_drive_script.gs）の共有ファイルを
// 読む・イベントを送る。メルヘンの閲覧ページ（index.html）とP’s CUBEのページ（pscube/viewer_bridge.mjs）で共通。
import { hedgedFetch } from './drive_fetch.mjs';

const SCRIPT_URL = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;
// rainbow：閲覧ページで付け外しした🌈（RAINBOW.md「iPhoneから付ける」、2026-10-11）。
// daily-learning：日次学習・採用中の候補（DAILY_LEARNING.md）。2026-11-12、一覧に無く、iPhoneでGoogleへ問い合わせる前に止まっていた。
// event-candidates：店舗別・イベント別の注目候補（参考・検証中）。PCが独立生成した公開用JSON。
export const SHARED_FILES = ['events', 'pscube-events', 'rainbow', 'event-history', 'diagnostic', 'pscube-validation', 'daily-learning', 'daily-learning-v2', 'event-candidates', 'pscube-absent'];
const POST_TIMEOUT_MS = 30000;
// 共有ファイルの読み込みの期限（2026-12-15）。最初のリクエストから、応答の見出しが届き、本文を読み終わるまでを通して数える。
// 期限が無いと、Googleが返事をしない・本文の途中で止まったときに、更新中の表示とボタンが戻らなかった（合成試験で180秒以上）。
// 返事が固まったときの出し直し（drive_fetch.mjs、8秒ごとに最大4本）を待てる長さにする。
export const SHARED_TIMEOUT_MS = 45000;

/** 共有ファイル（[file] は events・pscube-events）を読み、返事の文字をそのまま返す。[timeoutMs] を過ぎたら打ち切って例外にする。 */
export async function fetchShared(url, file, fetchImpl = (...args) => fetch(...args), { timeoutMs = SHARED_TIMEOUT_MS } = {}) {
  if (!SCRIPT_URL.test(url || '') || !SHARED_FILES.includes(file)) {
    throw new Error('共有カレンダーの読み込み先が不正です。');
  }
  const abort = new AbortController();
  let timer = 0;
  // 打ち切りの知らせが届かない通信（本文の読み込みが signal を見ない実装など）でも、期限で必ず戻る。
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error('共有カレンダーの読み込みが' + Math.round(timeoutMs / 1000) + '秒で終わらなかったため、やめました。'));
    }, timeoutMs);
  });
  const read = (async () => {
    const response = await hedgedFetch(url + '?file=' + file, { fetchImpl, signal: abort.signal });
    if (!response.ok) throw new Error('共有カレンダーを読めませんでした（' + response.status + '）。');
    return await response.text();
  })();
  read.catch(() => {});  // 期限で先に戻ったあとの打ち切りの例外は使わない
  try {
    return await Promise.race([read, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** イベントをスクリプトへ送る（text/plain で送るので事前確認の通信は出ない）。返事の文字を返す。 */
export async function postShared(url, text, fetchImpl = (...args) => fetch(...args)) {
  if (!SCRIPT_URL.test(url || '')) throw new Error('共有カレンダーの送り先が不正です。');
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), POST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: text, signal: abort.signal,
    });
    if (!response.ok) throw new Error('共有カレンダーに送れませんでした（' + response.status + '）。');
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}
