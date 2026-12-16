import {readWebArchive} from './archive.mjs';
import {emptyData, validateData, mergeData, parsePage, validDay, machineKey, dateEventKey, cleanEventName, mergeDateEvents, partitionSharedDateEvents} from './data.mjs';
import {applyGraphProbe} from './graph_probe.mjs';
import {REMOTE_KEY, fetchDrive, buildBackup, backupFileName} from './sync.mjs';
import {fetchShared, postShared} from '../shared_events.mjs';
import {rememberViewerHistory} from '../viewer_parts.mjs';
import {readBackupJson} from '../backup_stream.mjs';

// Reuse the old database and keys so the already imported records survive.
const open = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('database-pscube-viewer', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('state');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function read() {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('state');
      const data = tx.objectStore('state').get('data'), meta = tx.objectStore('state').get('meta');
      tx.oncomplete = () => resolve({data: data.result, meta: meta.result || {}});
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
async function write(data, meta, mergeMeta = false) {
  const db = await open();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('state', 'readwrite');
      const state = tx.objectStore('state'), current = state.get('data');
      const previousMeta = mergeMeta ? state.get('meta') : null;
      let failure;
      const commit = () => {
        if (current.readyState !== 'done' || (previousMeta && previousMeta.readyState !== 'done')) return;
        try {
          // Another tab or Drive refresh may have saved a graph after read().
          // Merge against the latest value inside this transaction, while
          // keeping explicit machine type edits (including null removals).
          // 2026-12-15（iPhoneで更新の途中に落ちる）：mergeData は中で両方を validateData し、検査済みの内容を返す。
          // validateData は検査済みの内容に掛けても同じ結果（実データ45,908件で確認）なので、外側で重ねて掛けない
          // （全履歴の写しが同時に増え、メモリの山になる）。data は save が検査済み、機種タイプは data の検査済みの値。
          const latest = current.result ? mergeData(current.result, data) : data;
          const types = new Map(data.machines.map(m => [machineKey(m), m.machine_type]));
          state.put({...latest, machines:latest.machines.map(m =>
            types.has(machineKey(m)) ? {...m, machine_type:types.get(machineKey(m))} : m)}, 'data');
          state.put(mergeMeta ? {...previousMeta.result, ...meta} : meta, 'meta');
        } catch (e) { failure = e; tx.abort(); }
      };
      current.onsuccess = commit;
      if (previousMeta) previousMeta.onsuccess = commit;
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = () => reject(failure || tx.error || new Error('端末に保存できませんでした。'));
    });
  } finally { db.close(); }
}
// 端末の本文を日別キャッシュへ引き継ぐ（前と同じ）。別の関数にして、読んだ本文を返ったら手放す（2026-12-15）。
async function rememberStored(url) {
  const saved = (await read()).data;
  if (saved) await rememberViewerHistory(url, 'pscube', saved);
}
function envelope(data, meta = {}, checked = false) {
  // checked：data が validateData の結果そのもの（もう一度掛けても同じ。写しを作らない、2026-12-15）。
  return JSON.stringify({...(checked ? data : validateData(data)),
    header: {source: 'pscube', exported_at: meta.exported_at ?? null},
    file: meta.file ?? 'P’s CUBE', loaded_at: meta.loaded_at ?? new Date().toISOString()});
}
export async function isPscubeFile(file) {
  if (/\.webarchive$/i.test(file.name)) return true;
  const head = await file.slice(0, 4096).text();
  return head.startsWith('bplist') || head.includes('WebMainResource') ||
    /"format"\s*:\s*"pscube-viewer"/.test(head) ||
    (/"rack"\s*:/.test(head) && /"graph"\s*:/.test(head));
}
export async function readPscubeFiles(files, existing) {
  const old = existing ?? (await read()).data;
  let data = old ? validateData(old) : emptyData();
  let exportedAt = null;
  for (const file of files) {
    let fresh;
    const head = (await file.slice(0, 4096).text()).replace(/^\uFEFF/, '').trimStart();
    if (/\.webarchive$/i.test(file.name) || !head.startsWith('{')) {
      fresh = parsePage(await readWebArchive(await file.arrayBuffer()));
    } else {
      const raw = (await readBackupJson(file.stream())).document;
      if (raw?.graph && raw?.rack) {
        data = applyGraphProbe(data, raw);
        continue;
      }
      fresh = validateData(raw); exportedAt = raw.exported_at ?? null;
    }
    data = mergeData(data, fresh);
  }
  return envelope(data, {file: files.map(f => f.name).join('、'), exported_at: exportedAt});
}
// Read and update only the event in one IDB transaction. Concurrent imports and
// other tabs cannot have their records replaced by a stale read of this page.
// name: 自由記入のイベント名。空・null は「イベントなし」（消した印として残す）。
async function setDateEvent(scope, day, name) {
  return setEventDays(scope, [day], name, true);
}
// イベントカレンダー（2026-10-08）：先の日・期間にも同じ名前を付ける。店舗・貸玉の記録があればよい
// （その日の記録は要らない。PC版 set_date_event_days と同じ）。名前の変わらない日は時刻を変えない。
async function setDateEventDays(scope, days, name) {
  return setEventDays(scope, days, name, false);
}
const EVENT_DAYS_MAX = 62;
async function setEventDays(scope, days, name, needDayRecords) {
  const match = /^pscube:(c\d+):(\d+(?:\.\d+)?)$/.exec(scope ?? '');
  if (!match || !Array.isArray(days) || !days.length || days.length > EVENT_DAYS_MAX || !days.every(validDay)) {
    throw new Error('イベントの店舗・日付が不正です。');
  }
  const cleaned = cleanEventName(name);
  const [, store, rate] = match, db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('state', 'readwrite'), state = tx.objectStore('state');
      const data = state.get('data'), meta = state.get('meta');
      let updated, failure;
      data.onsuccess = () => {
        try {
          if (!data.result) throw new Error('先にデータを読み込んでください。');
          const valid = validateData(data.result);
          const scoped = valid.records.filter(r => r.store === store && r.rate === rate);
          if (!scoped.length || (needDayRecords && !days.every(day => scoped.some(r => r.day === day)))) {
            throw new Error('この店舗・日付の記録がありません。');
          }
          const events = new Map((valid.date_events ?? []).map(e => [dateEventKey(e), e]));
          for (const day of days) {
            const key = dateEventKey({store,rate,day});
            const previous = events.get(key);
            if (previous && previous.name === cleaned) continue;
            if (!previous && cleaned == null) continue;
            const updatedAt = new Date(Math.max(Date.now(), previous ? Date.parse(previous.updated_at) + 1 : 0)).toISOString();
            events.set(key, {store,rate,day,name:cleaned,updated_at:updatedAt});
          }
          updated = validateData({...valid, date_events:[...events.values()]});
          state.put(updated, 'data');
        } catch (e) { failure = e; tx.abort(); }
      };
      tx.oncomplete = () => resolve(envelope(updated, meta.result ?? {}));
      tx.onerror = tx.onabort = () => reject(failure || tx.error || new Error('イベント名を端末に保存できませんでした。'));
    });
  } finally { db.close(); }
}

// 共有カレンダー（EVENT_CALENDAR.md、2026-10-08）：送るイベント（端末の date_events）。
async function timedEvents() {
  const saved = await read();
  return JSON.stringify(saved.data ? validateData(saved.data).date_events ?? [] : []);
}
const SHARED_EVENTS_NOTICE_KEY = 'database-pscube-shared-events-notice';
let sharedEventsNotice = null;
function setSharedEventsNotice(message) {
  sharedEventsNotice = message || null;
  try {
    if (typeof localStorage !== 'undefined') {
      if (sharedEventsNotice) localStorage.setItem(SHARED_EVENTS_NOTICE_KEY, sharedEventsNotice);
      else localStorage.removeItem(SHARED_EVENTS_NOTICE_KEY);
    }
  } catch {}
  if (sharedEventsNotice && typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(sharedEventsNotice);
  }
  // 画面には帯を出さない（2026-12-17 利用者「帯は出さない」。画面の上に重ねた帯が「戻る」などのボタンを
  // ふさいだため）。知らせは端末の記録（localStorage・console）と sharedEventsNotice() に残すだけ。
}

// 共有ファイル（{format: 'database-events', events}）のイベントを端末に足す。変わらなければ null。
// 既存の不整合が混ざっていても正常分は取り込み、不整合は黙って消さずに通知する（点検12）。
async function mergeShared(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    setSharedEventsNotice('共有イベントのファイルが読めないため、端末のイベントを保持しました。');
    return null;
  }
  if (!doc || typeof doc !== 'object' || typeof doc.error === 'string') return null;
  if (doc.format !== 'database-events' || !Array.isArray(doc.events)) {
    setSharedEventsNotice('共有イベントの形式が合わないため、端末のイベントを保持しました。');
    return null;
  }
  let partitioned;
  try {
    partitioned = partitionSharedDateEvents(doc.events);
  } catch {
    setSharedEventsNotice('共有イベントの一覧が上限を超えているか形式が合わないため、端末のイベントを保持しました。');
    return null;
  }
  if (partitioned.invalid.length > 0) {
    const first = partitioned.invalid[0];
    const sample = first && typeof first === 'object'
      ? [first.store, first.day, first.updated_at].filter(v => v != null && v !== '').map(String).join(' / ').slice(0, 80) || '項目不正'
      : '項目不正';
    setSharedEventsNotice(`共有イベントに形式の合わない項目が${partitioned.invalid.length}件あるため、その項目は取り込まずに元のデータを保持しました（${sample}）。`);
  } else {
    setSharedEventsNotice(null);
  }
  const incoming = partitioned.events;
  if (!incoming.length) return null;
  const saved = await read();
  if (!saved.data) return null;
  const valid = validateData(saved.data);
  const merged = validateData({...valid, date_events:mergeDateEvents(valid.date_events ?? [], incoming)});
  if (JSON.stringify(merged.date_events ?? []) === JSON.stringify(valid.date_events ?? [])) return null;
  await write(merged, saved.meta);
  return envelope(merged, saved.meta);
}

export function createPscubeBridge() {
  return {
    pickedEvents() { return null; },
    setDateEvent,
    setDateEventDays,
    // 共有カレンダー（P’s CUBEのページは、この橋渡しをそのまま databaseViewer に使う）。
    fetchShared,
    postShared,
    pscubeEvents: timedEvents,
    mergePscubeShared: mergeShared,
    timedEvents,
    mergeShared,
    sharedEventsNotice() { return sharedEventsNotice; },
    async importGraph(text) {
      const saved = await read();
      if (!saved.data) throw new Error('先にP’s CUBEのバックアップを読み込んでください。');
      const data = applyGraphProbe(saved.data, JSON.parse(text));
      return envelope(data, {...saved.meta, file: 'P’s CUBEグラフJSON'});
    },
    pick() {
      return new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file'; input.multiple = true;
        input.oncancel = () => resolve(null);
        input.onchange = async () => {
          if (!input.files?.length) { resolve(null); return; }
          try { resolve(await readPscubeFiles([...input.files])); } catch (error) { reject(error); }
        };
        input.click();
      });
    },
    async fromUrl(url) {
      if (!url || /^[a-z]+:/i.test(url) || url.startsWith('//')) return null;
      const response = await fetch(url);
      if (!response.ok) return null;
      const doc = await response.json();
      return envelope(validateData(doc), {file: url, exported_at: doc.exported_at});
    },
    async fromRemote(url, known) {
      // 2026-12-15（iPhoneで更新の途中に落ちる）：全履歴の写しを、使い終わったら手放す（変数に残すと、Googleの読み込み・
      // 統合の間も生き続けてメモリの山になる）。結果は前と同じ（mergeData は中で両方を検査し、検査済みの内容を返す）。
      await rememberStored(url);
      let result = await fetchDrive(url, known);
      if (result.unchanged) return null;
      const exportedAt = result.exportedAt;
      let fresh = result.data;
      result = null;
      let old = (await read()).data;
      let merged = old ? mergeData(old, fresh) : fresh;
      old = null; fresh = null;
      const text = envelope(merged, {file: 'Googleドライブ（自動）', exported_at: exportedAt}, true);
      merged = null;
      return text;
    },
    getRemote() { try { return localStorage.getItem(REMOTE_KEY); } catch { return null; } },
    setRemote(url) {
      try { if (url) localStorage.setItem(REMOTE_KEY, url); else localStorage.removeItem(REMOTE_KEY); } catch {}
    },
    async save(text) {
      // 旧データは書き込みトランザクション内で1回だけ読み、最新の内容と統合する。
      // 解析しただけの写し（raw）は、検査済みの写しを作ったら手放す（書き込みの間も残すとメモリの山になる、2026-12-15）。
      let raw = JSON.parse(text);
      const valid = validateData(raw);
      const meta = {exported_at: raw.header?.exported_at ?? null,
        file: raw.file ?? 'P’s CUBE', loaded_at: raw.loaded_at ?? new Date().toISOString()};
      raw = null;
      await write(valid, meta, true);
    },
    async load() {
      const saved = await read();
      return saved.data ? envelope(saved.data, saved.meta) : null;
    },
    // Googleドライブの更新でDartが端末の本文と合わせるときの要約（2026-12-15、iPhoneで更新の途中に落ちる）。
    // P’s CUBEは fromRemote の中で記録を統合済みで、Dartの統合（viewer_data.dart _mergeDecoded）が端末の本文から使うのは
    // 取得状況（sync_status）だけ。load() と同じ外枠を、機種・記録を空にして作る（validateData の sync_status は、
    // 保存した内容に source が無いので記録によらない）。全履歴の写し（文字列と解析）を作らない。無ければ null。
    async loadSummary() {
      const saved = await read();
      if (!saved.data) return null;
      const outer = envelope({...saved.data, machines: [], records: []}, saved.meta);
      return JSON.stringify({envelope: outer, days: [], pscube: true});
    },
    async exportBackup() {
      const saved = await read();
      if (!saved.data) throw new Error('まだデータを読み込んでいません。');
      const blob = new Blob([JSON.stringify(buildBackup(saved.data))], {type:'application/json'});
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = backupFileName(); a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    async setPscubeType(scope, machine, type) {
      if (![null, 'normal', 'other'].includes(type)) throw new Error('機種タイプが不正です。');
      const match = /^pscube:(c\d+):(\d+(?:\.\d+)?)$/.exec(scope ?? '');
      if (!match) throw new Error('店舗・貸玉が不正です。');
      const [, store, rate] = match;
      const normalize = s => String(s ?? '').replaceAll('+', ' ').replace(/\s+/g, ' ').trim();
      const targetMachine = normalize(machine);
      const db = await open();
      try {
        // 1回の readwrite トランザクション内で最新の保存内容を読み、対象機種の machine_type だけを書き換える。
        // 編集開始後に別タブが追加した台を history_days の置換で消さず、確定後の最新本文を返す（2026-12-13 点検②）。
        return await new Promise((resolve, reject) => {
          const tx = db.transaction('state', 'readwrite'), state = tx.objectStore('state');
          const data = state.get('data'), meta = state.get('meta');
          let updated, failure;
          data.onsuccess = () => {
            try {
              if (!data.result) throw new Error('先にデータを読み込んでください。');
              const valid = validateData(data.result);
              let found = false;
              const machines = valid.machines.map(m => {
                if (m.store === store && m.rate === rate && normalize(m.machine) === targetMachine) {
                  found = true; return {...m, machine_type: type};
                }
                return m;
              });
              if (!found) throw new Error('機種情報がありません。');
              updated = validateData({...valid, machines});
              state.put(updated, 'data');
            } catch (e) { failure = e; tx.abort(); }
          };
          tx.oncomplete = () => resolve(envelope(updated, meta.result ?? {}));
          tx.onerror = tx.onabort = () => reject(failure || tx.error || new Error('機種タイプを端末に保存できませんでした。'));
        });
      } finally { db.close(); }
    },
  };
}
