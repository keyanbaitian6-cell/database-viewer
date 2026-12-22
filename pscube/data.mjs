import {makeNetProbe, validateNetCapture, trimNetProbes, mergeNetCapture, makeSyncWrite, mergeSyncStatus} from '../capture_health.mjs';
export const FORMAT = 'pscube-viewer';
export const emptyData = () => ({ format: FORMAT, version: 1, machines: [], records: [] });
const fail = message => { throw new Error(message); };
const integer = x => Number.isSafeInteger(x) && x >= 0;
export const machineKey = r => JSON.stringify([r.store, r.rate, r.machine]);
export const recordKey = r => JSON.stringify([r.store, r.rate, r.machine, r.rack, r.day]);
export function validDay(day) {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}
const graphSafe = value => Number.isSafeInteger(value) && Math.abs(value) <= 10000000;
const graphDay = value => {
  if (!Number.isSafeInteger(value) || !/^\d{8}$/.test(String(value))) fail('グラフの日付が不正です。');
  const day = dayFromCompact(String(value));
  if (!validDay(day)) fail('グラフの日付が不正です。');
  return day;
};

/** 各日の始点と終点から差枚を計算する。欠測・不正な日は他の日へ波及させない。
 * 手動貼り付けは選択日を確認する。取り込みでは選択日が欠測でも正常な過去日を返す。 */
export function netMedalsOfProbe(raw, {requireSelected = true, reasons = new Map()} = {}) {
  const rack = typeof raw?.rack === 'string' && /^\d+$/.test(raw.rack) ? Number(raw.rack) : raw?.rack;
  if (!raw || !Number.isSafeInteger(rack) || rack < 1 ||
      !/^\d{8}$/.test(raw.day ?? '') || !raw.graph ||
      !Array.isArray(raw.graph.datas?.g) || !Array.isArray(raw.graph.datas?.p) ||
      raw.graph.datas.g.length < 1 || raw.graph.datas.g.length > 7 ||
      raw.graph.datas.p.length > 50000) fail('P’s CUBEのグラフJSONではありません。');
  const selectedDay = graphDay(Number(raw.day));
  const factor = raw.graph.anjYUnit ?? 1;
  if (!Number.isFinite(factor) || factor <= 0 || factor > 100000) fail('グラフの単位が不正です。');
  const found = new Map(), days = new Set(), fields = new Set(), lines = [];
  // 日付と系列の対応が曖昧な応答は、個々の点を採用する前に全体を拒否する。
  for (const line of raw.graph.datas.g) {
    if (!line || typeof line !== 'object') fail('グラフの日付・系列が不正です。');
    const day = graphDay(line.YMD_biz), x = line.xField, y = line.yField;
    if (day > selectedDay || days.has(day) || typeof x !== 'string' || typeof y !== 'string' ||
        !/^out-\d+$/.test(x) || !/^value-\d+$/.test(y) || fields.has(x) || fields.has(y)) {
      fail('グラフの日付・系列が不正です。');
    }
    days.add(day); fields.add(x); fields.add(y); lines.push({day,x,y});
  }
  const blank = value => value == null || value === '';
  for (const {day,x,y} of lines) {
    // 両方空の組は点ではない。片側だけ欠けた点は残して、その日を不正と判定する。
    const points = raw.graph.datas.p.filter(p => p && (Object.hasOwn(p,x) || Object.hasOwn(p,y)) &&
      !(blank(p[x]) && blank(p[y])));
    if (points.length < 2) { reasons.set(day,points.length ? 'short_series' : 'empty'); continue; }
    if (points.some((p, i) => !graphSafe(p[x]) || !graphSafe(p[y]) ||
        (i && p[x] < points[i - 1][x]))) { reasons.set(day,'invalid_points'); continue; }
    const net = (points.at(-1)[y] - points[0][y]) * factor;
    if (!Number.isSafeInteger(net) || Math.abs(net) > 1000000) { reasons.set(day,'invalid_net'); continue; }
    found.set(day, net);
  }
  if (requireSelected && !found.has(selectedDay)) fail('選択日のグラフがありません。');
  return found;
}

/** PC/Androidの台別ページ取得。サイト自身の認証済み通信を使い、差枚を同じ記録に載せる。
 *
 * 差枚の元データが取れない（通信失敗・拒否・形式の違い）ときも、台別の数値・グラフは今までどおり
 * 返して保存させ、差枚は空欄のまま（0にしない）`net_warning` に理由を付ける。巡回を止めないため
 * （利用者の選択、2026-10-03）。翌日以降にその台を開けば、過去6日分の差枚もそこで埋まる。 */
export async function capturePageWithNet(page, site = window) {
  const captured = parsePage(page);
  const url = siteUrl(page.url);
  if (!url.pathname.endsWith('nc-v06-001.php')) return captured;
  const rack = Number(url.searchParams.get('cd_dai'));
  const day = url.hash.slice(1);
  const checked_at = new Date().toISOString();
  let graph, networkStatus, started = false;
  const diagnose = (records, reason, values = new Map(), reasons = new Map()) => {
    const missing = records.findIndex(r => !values.has(r.day));
    const sample = graph && missing >= 0 ? makeNetProbe({rack,day,graph},records) : {};
    return records.map((r,i) => ({...r,net_capture:{version:1,
      status:values.has(r.day) ? 'ok' : reason === 'network' ? 'network' : reason === 'not_ready' ? 'unavailable' :
        ['missing_series','empty'].includes(reasons.get(r.day) || reason) ? 'empty' : 'invalid',
      reason:values.has(r.day) ? 'ok' : reasons.get(r.day) || reason,checked_at,
      ...(networkStatus != null ? {http_status:networkStatus} : {}),...(i===missing ? sample : {})}}));
  };
  try {
    if (!site.api?.apikey || !site.api?.token || typeof site.jQuery?.ajax !== 'function') {
      fail('サイトの通信の準備ができていません');
    }
    started = true;
    const response = await new Promise((resolve, reject) => {
      site.jQuery.ajax({
        url: 'nc-m06-003.php',
        data: {cd_dai: String(rack), YMD_biz: day,
          apikey: site.api.apikey, _i: site.api.token._i, _t: site.api.token._t},
        dataType: 'json', timeout: 12000,
      }).done(resolve).fail((xhr) => {
        networkStatus = Number.isInteger(xhr?.status) && xhr.status >= 0 && xhr.status <= 599 ? xhr.status : 0;
        reject(new Error(`通信に失敗しました（HTTP ${xhr?.status ?? '?'}）`));
      });
    });
    graph = response?.Graph?.src;
    const reasons = new Map();
    const values = netMedalsOfProbe({rack, day, graph}, {requireSelected:false,reasons});
    const rows = captured.records.map(record => ({
      ...record, ...(values.has(record.day) ? {net_medals: values.get(record.day)} : {}),
    }));
    const result = {...captured, ...validateData({...captured, records:diagnose(rows,'missing_series',values,reasons)})};
    if (!values.has(dayFromCompact(day))) result.net_warning = '差枚は未取得：選択日のグラフがありません。';
    return result;
  } catch (error) {
    return {...captured, records:diagnose(captured.records,!started ? 'not_ready' : networkStatus != null ? 'network' : 'invalid_response'),
      net_warning: `差枚は未取得：${String(error?.message ?? error).slice(0, 120)}`};
  }
}
function dayFromCompact(s) {
  if (!/^\d{8}$/.test(s || '')) fail('営業日を特定できません。日付を選んで保存してください。');
  const day = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}`;
  if (!validDay(day)) fail('営業日が不正です。');
  return day;
}
export function siteUrl(raw, base) {
  const u = new URL(raw, base);
  if (u.origin !== 'https://www.pscube.jp' || u.username || u.password ||
      !/^\/dedamajyoho-P-townDMMpachi\/c\d+\/cgi-bin\/nc-v(?:03-001|05-011|06-001)\.php$/.test(u.pathname)) {
    fail('対象のP’s CUBEページではありません。');
  }
  return u;
}
function storeOf(url) { return url.pathname.match(/\/(c\d+)\//)[1]; }
/** 全台一覧に並ぶ日付タブ（YYYY-MM-DD、古い順）。読めなければ空。保存の判定には使わず、取り込み日の
 * タブが無い機種（入れ替えで入った新台など）を見分けるためだけに返す。新台はその日からのタブしか無く、
 * 前日を指定して開くとサイトは最新のタブを選ぶ（2026-10-19 利用者が実サイトで確認）。 */
export function tableDays(root) {
  try {
    const days = [...root.querySelectorAll('[data-ymd]')].map(n => n.getAttribute('data-ymd'))
      .filter(v => /^\d{8}$/.test(v || '')).map(v => `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6)}`).filter(validDay);
    return [...new Set(days)].sort();
  } catch {
    return [];
  }
}
function sameStore(raw, store) {
  const u = siteUrl(raw);
  if (storeOf(u) !== store) fail('店舗が異なるリンクが含まれています。');
  return u;
}
const text = node => node?.textContent?.trim() || '';
function numberText(raw) {
  const value = String(raw).replaceAll(',', '').trim();
  if (!/^\d+$/.test(value) || !integer(Number(value))) fail('数値が未表示か不正です。読み込み完了後に保存してください。');
  return Number(value);
}
function pointsOf(path) {
  const source = path.replace(/\s+M0,0\s+L0,0\s*$/, '').trim();
  const token = /([ML])\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/g;
  const points = []; let end = 0, match;
  while ((match = token.exec(source))) {
    if (source.slice(end, match.index).trim() || match[1] !== (points.length ? 'L' : 'M')) fail('グラフの線の形式に対応していません。');
    points.push([Number(match[2]), Number(match[3])]); end = token.lastIndex;
  }
  if (source.slice(end).trim() || points.length < 2 || points.length > 50000 ||
      points.some((p, i) => i && p[0] < points[i - 1][0])) fail('グラフの線を読み取れません。');
  return points;
}
function extractGraph(container, kind) {
  if (!container) return null;
  const curves = [...container.querySelectorAll('path')].filter(p => kind === 'daily'
    ? p.classList.contains('amcharts-graph-stroke')
    : p.getAttribute('stroke')?.toLowerCase() === '#f0e448' && p.getAttribute('stroke-width') === '2');
  if (!curves.length) return null;
  if (curves.length !== 1) fail('グラフ線が複数あるため取り込みを止めました。');
  const points = pointsOf(curves[0].getAttribute('d') || '');
  const candidates = [...container.querySelectorAll('path')].filter(p => kind === 'daily'
    ? p.classList.contains('amcharts-axis-zero-grid')
    : p.getAttribute('stroke')?.toLowerCase() === '#ffffff' && p.getAttribute('stroke-width') === '0');
  const zeros = candidates.map(p => pointsOf(p.getAttribute('d') || ''))
    .filter(ps => ps.every(p => p[1] === ps[0][1]) && ps.at(-1)[0] > ps[0][0]);
  if (zeros.length !== 1) fail('グラフのゼロ線を特定できません。');
  // Both chart variants provide the guide and curve in their plot-local coordinates.
  // Validate the starting zero too; unknown chart layouts must not silently shift the line.
  const zeroY = zeros[0][0][1];
  if (Math.abs(points[0][1] - zeroY) > 1) fail('グラフとゼロ線の座標を確認できません。');
  return { kind, zero_y: zeroY, points };
}

// 全台一覧の台ごとの数値の欄。すべて空（または「-」だけ）の台は、その日の数値が無い台。
const NUMBER_KEYS = ['toku1-count', 'toku5-count', 'toku4-count', 'sum_game', 'sadama_s'];
const BLANK = /^[-‐－ー―\s]*$/;
export function parsePage(page) {
  const url = siteUrl(page.url), store = storeOf(url);
  // Template content is inert: images, scripts and frames are never attached to the page.
  const template = document.createElement('template');
  template.innerHTML = page.html;
  const dom = template.content;
  const data = emptyData();
  const missingHistoryDays = [];
  const missingRacks = [];
  // 台別ページの1列目（サイトの「本日」）の日付。保存する側が7日分の範囲を確かめるのに使う。
  let historyLatestDay = null;
  if (url.pathname.endsWith('nc-v03-001.php')) {
    if (url.searchParams.get('cd_ps') !== '2') fail('スロットの機種一覧を保存してください。');
    for (const card of dom.querySelectorAll('#ulKI a.btn-ki')) {
      const link = siteUrl(card.getAttribute('href'), url), rate = link.searchParams.get('bai');
      if (storeOf(link) !== store || link.searchParams.get('cd_ps') !== '2' || !rate) fail('機種リンクを確認できません。');
      const count = text(card.querySelector('.nc-lower')).match(/^(\d+)台$/);
      if (!count) fail('機種の設置台数を確認できません。');
      data.machines.push({ store, rate, machine: text(card.querySelector('.nc-label')), expected_count: Number(count[1]), url: link.href });
    }
    if (!data.machines.length) fail('機種一覧がありません。認証・読み込み完了後に保存してください。');
    return validateData(data);
  }
  const machine = text(dom.querySelector('title')).split('｜').at(-1)?.trim();
  if (!machine || machine.includes('P\'sCUBE')) fail('機種名を特定できません。');
  const machineLink = url.pathname.endsWith('nc-v05-011.php') ? url
    : siteUrl(dom.querySelector('a[href*="nc-v05-011.php"][href*="bai="]')?.getAttribute('href') || '', url);
  const rate = machineLink.searchParams.get('bai');
  if (!rate || storeOf(machineLink) !== store) fail('貸玉を特定できません。');
  data.machines.push({ store, rate, machine, expected_count: null, url: machineLink.href });
  const update = text(dom).match(/(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})\s*更新/);
  const observed_at = update ? `${update[1]}-${update[2]}-${update[3]}T${update[4]}:${update[5]}:00+09:00` : null;
  if (url.pathname.endsWith('nc-v05-011.php')) {
    if (url.searchParams.get('cd_ps') !== '2' && text(dom.querySelector('h1')) !== 'SLOT') fail('スロットのページを保存してください。');
    const selected = dom.querySelectorAll('[data-ymd].selected');
    if (selected.length !== 1) fail('対象営業日を確認できません。');
    const day = dayFromCompact(selected[0].getAttribute('data-ymd'));
    for (const card of dom.querySelectorAll('li[id^="li-"]')) {
      const rack = numberText(card.id.slice(3));
      const rows = Object.fromEntries([...card.querySelectorAll('tr[data-key]')].map(row => [row.dataset.key, text(row.querySelector('td:last-child'))]));
      // リンクが無いときに空の値から全台一覧の住所を作らない（台別ページの住所として保存の検査で
      // 「対象のP’s CUBEページではありません」になり、理由が分からなかった。2026-10-19）。
      const href = card.querySelector('a[href*="nc-v06-001.php"]')?.getAttribute('href');
      // 過去の日の全台一覧にも今の台が並ぶ（前の日の台数は出ない、2026-10-19 利用者）。増台した台はその日の数値も
      // 台別ページへのリンクも無いことがあるので、リンクも数値もすべて空の台だけ「その日は無かった台」として返す。
      // 0で埋めない。保存してよいか（過去の日か・台数が合うか）はPC・Androidの保存側が決める。
      if (!href && NUMBER_KEYS.every(key => BLANK.test(rows[key] ?? ''))) {
        missingRacks.push(rack);
        continue;
      }
      if (!href) fail(`${rack}番台の台別ページへのリンクがありません。数値が表示されてから保存してください。`);
      const link = siteUrl(href, url);
      data.records.push({ store, rate, machine, rack, day, observed_at,
        bb: numberText(rows['toku1-count']), rb: numberText(rows['toku5-count']),
        at_art: numberText(rows['toku4-count']), games: numberText(rows.sum_game), my: numberText(rows.sadama_s),
        detail_url: link.href, graph: extractGraph(card.querySelector(`[id="ca-${rack}"]`), 'overview') });
    }
  } else {
    if (text(dom.querySelector('h1')) !== 'SLOT') fail('スロットの台別ページを保存してください。');
    const rack = numberText(url.searchParams.get('cd_dai'));
    const day = dayFromCompact(url.hash.slice(1));
    const heading = text(dom.querySelector('h2')).match(/台番号\s*(\d+)/);
    if (!heading || Number(heading[1]) !== rack) fail('台番号とページの内容が一致しません。');
    const columns = [...dom.querySelectorAll('td.column')];
    if (columns.length !== 7) fail('7日分の表が揃っていません。');
    // 列の日付は、その列のグラフ枠（CHART-yyyymmdd の中の svg{i}）から読む。台別ページの7列は、
    // #以降の日付に関係なくサイトの「本日」から並ぶ（2026-10-06 実サイトで確認）。#以降を1列目の日付と
    // みなすと、取り込み日を指定したとき、今日の途中の数値をその日として保存し、日付が1日ずつずれる。
    const columnDays = columns.map((_, i) => {
      const id = dom.querySelector(`#svg${i}`)?.closest('[id^="CHART-"]')?.id ?? '';
      if (!/^CHART-\d{8}$/.test(id)) fail('日別の表の日付を確認できません。');
      return dayFromCompact(id.slice(6));
    });
    columnDays.forEach((columnDay, i) => {
      const at = new Date(`${columnDays[0]}T00:00:00Z`); at.setUTCDate(at.getUTCDate() - i);
      if (columnDay !== at.toISOString().slice(0, 10)) fail('日別の表の日付が連続していません。');
    });
    if (!columnDays.includes(day)) fail('選んだ日がこの台の7日分にありません。');
    historyLatestDay = columnDays[0];
    columns.forEach((column, i) => {
      const values = [...column.querySelectorAll(':scope > div > div')].map(text);
      if (values.length !== 8 || values[0] !== (i ? `${i}日前` : '本日')) fail('日別の表の並びを確認できません。');
      const recordDay = columnDays[i];
      // 選んだ日より新しい列（営業中の今日など）は保存しない。
      if (recordDay > day) return;
      const link = new URL(url); link.hash = recordDay.replaceAll('-', '');
      // 新台・入れ替え後は、過去の列の値がすべて空でグラフも無い。
      // 選んだ日と一部だけ欠けた列は読み込み途中の可能性があるため従来どおり拒否する。
      const graphContainer = dom.querySelector(`#svg${i}`);
      if (recordDay !== day && values.slice(1).every(value => value === '') &&
          !graphContainer?.querySelector('path.amcharts-graph-stroke')) {
        missingHistoryDays.push(recordDay);
        return;
      }
      data.records.push({ store, rate, machine, rack, day: recordDay, observed_at,
        bb: numberText(values[1]), rb: numberText(values[2]), at_art: numberText(values[3]),
        games: numberText(values[5]), my: numberText(values[6]), detail_url: link.href,
        graph: extractGraph(graphContainer, 'daily') });
    });
  }
  if (!data.records.length) fail('台の数値がありません。読み込み完了後に保存してください。');
  return {...validateData(data),
    ...(missingRacks.length ? {missing_racks: missingRacks} : {}),
    ...(missingHistoryDays.length ? {missing_history_days: missingHistoryDays} : {}),
    ...(historyLatestDay ? {history_latest_day: historyLatestDay} : {})};
}

/**
 * 自動取り込み用：表示中のページを今取り込めるか（PC・Androidで共用。仕様：database/PSCUBE_AUTO_CAPTURE.md）。
 * 対象の3種類のページで必要な表示がそろっていれば ready。それ以外（人間確認・同意・読み込み中・
 * 対象外のページ）は理由つきで待つ。ページの操作はしない（読むだけ）。signature は同じページの
 * 二重保存を防ぐための識別（台別ページは日付のhashを含む）。
 */
export function autoPageState(rawUrl, dom) {
  let url;
  try { url = siteUrl(rawUrl); } catch {
    return { ready: false, reason: '対象のページではありません（人間確認・同意の画面なら手動で操作してください）' };
  }
  const has = selector => !!dom.querySelector(selector);
  // 人間確認・約款の同意の画面（hCaptchaの窓、または注意書き）。ここではONのまま待つ。
  const challenge = has('iframe[src*="hcaptcha"]') ||
    /ロボットでないこと|約款に同意して|私は人間です/.test(dom.body?.textContent ?? '');
  if (challenge) return { ready: false, challenge: true, reason: '人間確認・同意の画面（手動で操作してください）' };
  // 対象のページなのに表示がそろわない。続くときはサイトに止められた可能性がある（missing）。
  const wait = reason => ({ ready: false, missing: true, reason });
  const path = url.pathname;
  if (path.endsWith('nc-v03-001.php')) {
    if (url.searchParams.get('cd_ps') !== '2') return { ready: false, reason: 'スロットの機種一覧ではありません' };
    if (!has('#ulKI a.btn-ki')) return wait('機種一覧の表示待ち（人間確認・同意の画面なら手動で操作してください）');
    const identity = new URL(url); identity.hash = '';
    return { ready: true, kind: '機種一覧', signature: identity.href };
  }
  if (path.endsWith('nc-v05-011.php')) {
    if (!has('li[id^="li-"]') || dom.querySelectorAll('[data-ymd].selected').length !== 1) {
      return wait('全台一覧の表示待ち（人間確認・同意の画面なら手動で操作してください）');
    }
    const identity = new URL(url); identity.hash = '';
    // day：選ばれている日付タブ。取り込み日を指定しているとき、合っているかの確認に使う。
    const day = dayFromCompact(dom.querySelector('[data-ymd].selected').getAttribute('data-ymd'));
    // days：並んでいる日付タブ（古い順）。取り込み日のタブが無い機種（新台・入れ替え）だけは、表示中の日が違っても
    // 読み取りへ進め、保存側（Store）が確かめて飛ばす。それ以外の日付違いは今までどおり待つ（2026-10-22）。
    return { ready: true, kind: '全台一覧', signature: identity.href, day, days: tableDays(dom) };
  }
  if (!/^#\d{8}$/.test(url.hash)) return { ready: false, reason: '台別ページの日付がまだ決まっていません' };
  if (dom.querySelectorAll('td.column').length !== 7) {
    return wait('台別7日分の表示待ち（人間確認・同意の画面なら手動で操作してください）');
  }
  return { ready: true, kind: '台別7日分', signature: url.href, day: dayFromCompact(url.hash.slice(1)) };
}

export const dateEventKey = e => JSON.stringify([e.store, e.rate, e.day]);
/** イベント名の最大文字数（メルヘンのイベント名と同じ60文字）。 */
export const DATE_EVENT_MAX = 60;
/** 末尾イベの印（以前の形）を読み替えるイベント名。 */
export const SUFFIX_EVENT_NAME = '末尾イベ';
const pscubeEventTime = v => {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):?(\d{2}))$/.exec(v);
  if (!m || !validDay(m[1])) return null;
  const hh = Number(m[2]), mm = Number(m[3]), ss = Number(m[4]);
  if (hh > 23 || mm > 59 || ss > 59) return null;
  let zone = 'Z';
  if (m[6] !== 'Z') {
    const oh = Number(m[8]), om = Number(m[9]);
    if (oh > 23 || om > 59) return null;
    zone = `${m[7]}${m[8]}:${m[9]}`;
  }
  const frac = (m[5] || '').slice(0, 6).padEnd(6, '0');
  const head = `${m[1]}T${m[2]}:${m[3]}:${m[4]}`;
  const ms = Date.parse(`${head}.${frac.slice(0, 3)}${zone}`);
  const normalized = `${head}${m[5] ? '.' + m[5] : ''}${zone}`;
  return Number.isFinite(ms) ? {ms, us: Number(frac.slice(3, 6)), normalized} : null;
};
const pscubeCompareEventTime = (a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.us - b.us);
const normalizeEventTime = v => pscubeEventTime(v)?.normalized ?? null;
const eventTime = v => normalizeEventTime(v) !== null;
const eventScope = e => e && typeof e.store === 'string' && /^c\d{1,39}$/.test(e.store) &&
  typeof e.rate === 'string' && /^\d+(?:\.\d+)?$/.test(e.rate) && validDay(e.day);
/** イベント名を整える。空・60文字超・改行などの制御文字は使えない（null は「イベントなし」）。 */
export function cleanEventName(name) {
  if (name == null) return null;
  if (typeof name !== 'string') fail('イベント名が不正です。');
  const text = name.trim();
  if (!text) return null;
  // 文字数は PC（Python の len）と同じく1字ずつ数える（🌈 などの絵文字も1字。length では2。2026-11-22、Codexの点検 #12）。
  if ([...text].length > DATE_EVENT_MAX || /[\u0000-\u001f\u007f]/.test(text)) fail(`イベント名は1〜${DATE_EVENT_MAX}文字で入力してください。`);
  return text;
}
/** 同じ店舗・貸玉・日付は、更新時刻が新しい方（同じなら後から来た方）を残す。 */
export function mergeDateEvents(stored = [], incoming = []) {
  const events = new Map(stored.map(e => [dateEventKey(e), e]));
  for (const e of incoming) {
    const previous = events.get(dateEventKey(e));
    const incomingAt = pscubeEventTime(e.updated_at);
    const previousAt = previous ? pscubeEventTime(previous.updated_at) : null;
    if (!previous || (incomingAt != null && (previousAt == null || pscubeCompareEventTime(incomingAt, previousAt) >= 0))) {
      events.set(dateEventKey(e), e);
    }
  }
  return [...events.values()];
}
/**
 * 共有ファイル（pscube-events-shared.json）のイベント一覧を Google スクリプト（validEvents）と同じ条件で検査し、
 * 取り込める正常分と既存の不整合分に分ける（点検12）。削除は明示的な null のみ受け付ける。
 */
export function partitionSharedDateEvents(raw) {
  if (!Array.isArray(raw) || raw.length > 100000) fail('共有イベントの一覧が不正です。');
  const valid = [], invalid = [];
  for (const e of raw) {
    const normalizedAt = e && typeof e === 'object' ? normalizeEventTime(e.updated_at) : null;
    const hasName = e && typeof e === 'object' && Object.hasOwn(e, 'name');
    let name = undefined;
    if (hasName) {
      if (e.name === null) name = null;
      else if (typeof e.name === 'string') {
        const trimmed = e.name.trim();
        if (trimmed.length > 0 && [...trimmed].length <= DATE_EVENT_MAX && !/[\u0000-\u001f\u007f]/.test(trimmed)) {
          name = trimmed;
        }
      }
    }
    if (!eventScope(e) || !normalizedAt || name === undefined) {
      invalid.push(e);
      continue;
    }
    valid.push({store: e.store, rate: e.rate, day: e.day, name, updated_at: normalizedAt});
  }
  return {events: mergeDateEvents([], valid), invalid};
}
/**
 * 日付ごとのイベント名（自由記入、2026-10-06）。{store, rate, day, name, updated_at}。name が null の
 * 記録は「イベントを消した」印で、古いバックアップを読んでも消したイベントが戻らないよう残す。
 * 以前の末尾イベの印（suffix_events、enabled）は「末尾イベ」という名前（外した印は null）に読み替える。
 */
export function validateDateEvents(raw, legacySuffix) {
  const read = (list, convert, what) => {
    if (list == null) return [];
    if (!Array.isArray(list) || list.length > 100000) fail(`${what}が不正です。`);
    const result = list.map(e => {
      const normalizedAt = e && typeof e === 'object' ? normalizeEventTime(e.updated_at) : null;
      if (!eventScope(e) || !normalizedAt) fail(`${what}が不正です。`);
      return {store:e.store, rate:e.rate, day:e.day, name:convert(e), updated_at:normalizedAt};
    });
    if (new Set(result.map(dateEventKey)).size !== result.length) fail(`${what}が重複しています。`);
    return result;
  };
  const legacy = read(legacySuffix, e => {
    if (typeof e.enabled !== 'boolean') fail('末尾イベの印が不正です。');
    return e.enabled ? SUFFIX_EVENT_NAME : null;
  }, '末尾イベの印');
  const events = read(raw, e => {
    if (!Object.hasOwn(e, 'name')) fail('イベント名が不正です。');
    return cleanEventName(e.name);
  }, 'イベント名');
  return mergeDateEvents(legacy, events);
}
/** 今までに付けたイベント名（新しく使った順、重複なし）。入力欄の候補に使う。 */
export function dateEventNames(events = []) {
  const latest = new Map();
  for (const e of events) {
    if (e.name == null) continue;
    const time = pscubeEventTime(e.updated_at);
    if (!time) continue;
    if (!latest.has(e.name) || pscubeCompareEventTime(time, latest.get(e.name)) > 0) latest.set(e.name, time);
  }
  return [...latest].sort((a, b) => pscubeCompareEventTime(b[1], a[1]) || a[0].localeCompare(b[0], 'ja')).map(([name]) => name);
}

// アナスロで補った台の推定差枚（PC anaslo_net.valid・Dart validPscubeNetEstimate・共有カレンダー pscubeNetEstimate と
// 同じ形、2026-11-06）。この読み取りと同期スクリプト（ここから作る）で落とさない。
export function validNetEstimate(e) {
  return !!e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length === 3 && Number.isSafeInteger(e.value) &&
    Math.abs(e.value) <= 1000000 && typeof e.sure === 'boolean' && e.method === 'anaslo-graph-v1';
}

// 台データオンラインの台の推定差枚（PC daidata_net.valid・Dart validDaidataNetEstimate と同じ形、2026-12-22）。
export function validDaidataNetEstimate(e) {
  return !!e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length === 3 && Number.isSafeInteger(e.value) &&
    Math.abs(e.value) <= 1000000 && typeof e.sure === 'boolean' && e.method === 'daidata-graph-v1';
}

// サイトセブンの台の推定差枚（PC site777_net.valid・Dart validSite777NetEstimate と同じ形、2026-11-07）。
// グラフ画像の目盛りから読んだ値。旧方式は50枚単位、新方式は1枚単位。
const site777LegacyEstimateMethod = 'site777-axis-pixels-v1';
const site777EstimateMethod = 'site777-axis-pixels-v2';
export function validSite777NetEstimate(e) {
  return !!e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length === 3 && Number.isSafeInteger(e.value) &&
    Math.abs(e.value) <= 1000000 && typeof e.sure === 'boolean' &&
    (e.method === site777EstimateMethod || (e.method === site777LegacyEstimateMethod && e.value % 50 === 0));
}

// サイトセブンの台は、営業日の23:30以降に取り込んだものを確定とする（2026-11-10 利用者「23時半以降に取り込みだしたやつも
// 飛ばしていいです。23時45分くらいに最終更新だから」。2026-11-08 は翌日0:30だった）。PC site777_final・Dart site777Final と同じ。時刻が読めない台は確定（置き換えない）。
export function site777Final(r) {
  const captured = Date.parse(r?.source_captured_at), start = Date.parse(`${r?.day}T00:00:00+09:00`);
  return !Number.isFinite(captured) || !Number.isFinite(start) || captured >= start + (23 * 60 + 30) * 60000;
}

// 確定前のサイトセブン・台データオンラインの台を、あとで取り込んだ台で置き換えるか（PC site777_supersedes・Dart site777Supersedes と同じ）。
export function site777Supersedes(old, fresh) {
  if (!old || !['site777', 'daidata'].includes(old.source_site) || !['site777', 'daidata'].includes(fresh?.source_site) || site777Final(old)) return false;
  const before = Date.parse(old.source_captured_at), after = Date.parse(fresh.source_captured_at);
  return Number.isFinite(before) && Number.isFinite(after) && after > before;
}

export function validateAnasloRecord(r) {
  let url; try { url = new URL(r.source_url); } catch { fail('アナスロ履歴の出典が不正です。'); }
  if (url.origin !== 'https://ana-slo.com' || url.username || url.password || !url.pathname.startsWith(`/${r.day}-`) ||
      !/^[0-9a-f]{64}$/.test(r.source_sha256) || typeof r.source_machine !== 'string' || !r.source_machine.trim() ||
      ['my', 'detail_url', 'observed_at', 'graph', 'net_medals'].some(k => !Object.hasOwn(r, k) || r[k] !== null)) fail('アナスロ履歴の出典または欠損値が不正です。');
}

/** サイトセブンはP-STATIONの20スロの補完専用。差枚・ART欠損を0に変えない。 */
export function validateSite777Record(r) {
  let u; try {u=new URL(r.source_url);} catch {fail('サイトセブンの出典が不正です。');}
  if (u.origin!=='https://m.site777.jp' || u.username || u.password || u.pathname!=='/f/D3300.do' ||
      u.searchParams.get('pmc')!=='04034001' || u.searchParams.get('urt')!=='2000' ||
      !/^\d+$/.test(u.searchParams.get('mdc')||'') ||
      ['pmc','urt','mdc','dtdd','pan'].some(k=>u.searchParams.getAll(k).length>1) ||
      r.store!=='c740601' || r.rate!=='20' || !validDay(r.day) ||
      typeof r.source_machine!=='string' || !r.source_machine.trim() ||
      typeof r.source_sha256!=='string' || !/^[0-9a-f]{64}$/.test(r.source_sha256) ||
      ['my','at_art','graph','detail_url','observed_at','net_medals'].some(k=>!Object.hasOwn(r,k)) ||
      ['detail_url','observed_at','net_medals'].some(k=>r[k]!==null) || (Object.hasOwn(r,'net_estimate') && !validSite777NetEstimate(r.net_estimate)) || r.net_capture!=null ||
      ['my','at_art'].some(k=>r[k]!==null&&(!integer(r[k])||r[k]>1000000))) fail('サイトセブンの出典・数値・欠損値が不正です。');
  const label=typeof r.source_day_label==='string'&&r.source_day_label.match(/^(\d{1,2})\/(\d{1,2})$/);
  const captured=Date.parse(r.source_captured_at);
  const age=Number.isFinite(captured)?(Date.parse(new Date(captured+9*3600000).toISOString().slice(0,10))-Date.parse(r.day))/86400000:NaN;
  if (!label || Number(label[1])!==Number(r.day.slice(5,7)) || Number(label[2])!==Number(r.day.slice(8,10)) ||
      typeof r.source_captured_at!=='string' || !r.source_captured_at.endsWith('+09:00') || !(age>=0&&age<=9))
    fail('サイトセブンの採取日と営業日が不正です。');
  const s=r.source_graph,g=r.graph;
  if (!s || s.format!=='site777-yellow-pixels-v1' || s.width!==260 || s.height!==226 ||
      typeof s.image_sha256!=='string' || !/^[0-9a-f]{64}$/.test(s.image_sha256)) fail('サイトセブンの原画像の出典が不正です。');
  if (g===null && ['zero_line_unknown','curve_unknown'].includes(s.error)) return;
  if (!g || g.kind!=='daily' || !Number.isFinite(g.zero_y) || g.zero_y<0 || g.zero_y>226 ||
      !Array.isArray(g.points) || g.points.length<2 || g.points.length>260 ||
      g.points.some(p=>!Array.isArray(p)||p.length!==2||!p.every(Number.isFinite)||p[0]<0||p[0]>260||p[1]<0||p[1]>226))
    fail('サイトセブンの画像とグラフ座標が一致しません。');
}

/** 台データオンラインはP-STATION（101200）の20スロ補完専用。差枚・ART欠損を0に変えない。 */
export function validateDaidataRecord(r) {
  let u; try {u=new URL(r.source_url);} catch {fail('台データオンラインの出典が不正です。');}
  const seenKeys = new Set();
  for (const k of u.searchParams.keys()) {
    if (seenKeys.has(k)) fail('台データオンラインの出典URLに重複項目があります。');
    seenKeys.add(k);
  }
  const model = u.searchParams.get('model') || '';
  const hist = u.searchParams.get('hist_num');
  if (u.origin!=='https://daidata.goraggio.com' || u.username || u.password || u.pathname!=='/101200/unit_list' ||
      u.searchParams.get('ps')!=='S' || u.searchParams.get('ballPrice')!=='20.00' || u.searchParams.get('tab')!=='graph' ||
      !model.trim() || model.length>200 || (hist!==null && !/^[0-7]$/.test(hist)) ||
      r.store!=='c740601' || r.rate!=='20' || !validDay(r.day) ||
      typeof r.source_machine!=='string' || !r.source_machine.trim() ||
      typeof r.source_sha256!=='string' || !/^[0-9a-f]{64}$/.test(r.source_sha256) ||
      ['my','at_art','graph','detail_url','observed_at','net_medals'].some(k=>!Object.hasOwn(r,k)) ||
      ['detail_url','observed_at','net_medals'].some(k=>r[k]!==null) || (Object.hasOwn(r,'net_estimate') && !validDaidataNetEstimate(r.net_estimate)) || r.net_capture!=null ||
      ['my','at_art'].some(k=>r[k]!==null&&(!integer(r[k])||r[k]>1000000))) fail('台データオンラインの出典・数値・欠損値が不正です。');
  const captured=Date.parse(r.source_captured_at);
  const age=Number.isFinite(captured)?(Date.parse(new Date(captured+9*3600000).toISOString().slice(0,10))-Date.parse(r.day))/86400000:NaN;
  if (r.source_day_label!==r.day || typeof r.source_captured_at!=='string' || !r.source_captured_at.endsWith('+09:00') || !(age>=0&&age<=9))
    fail('台データオンラインの採取日と営業日が不正です。');
  const s=r.source_graph,g=r.graph;
  if (!s || s.format!=='daidata-svg-v1' || s.width!==370 || s.height!==400 ||
      typeof s.svg_sha256!=='string' || !/^[0-9a-f]{64}$/.test(s.svg_sha256)) fail('台データオンラインの原グラフ情報が不正です。');
  if (g===null && ['zero_line_unknown','curve_unknown'].includes(s.error)) return;
  if (!g || g.kind!=='daily' || !Number.isFinite(g.zero_y) || g.zero_y<0 || g.zero_y>400 ||
      !Array.isArray(g.points) || g.points.length<2 || g.points.length>5000 ||
      g.points.some(p=>!Array.isArray(p)||p.length!==2||!p.every(Number.isFinite)||p[0]<0||p[0]>370||p[1]<0||p[1]>400))
    fail('台データオンラインのグラフ座標が不正です。');
}

export function validateData(raw) {
  if (raw?.format !== FORMAT || raw.version !== 1 || !Array.isArray(raw.machines) || !Array.isArray(raw.records) || (raw.history !== true && raw.records.length > 100000) || raw.machines.length > 10000) fail('P’s CUBEの保存ファイルではありません。');
  if (raw.history === true) {
    const days = new Map();
    for (const r of raw.records) { const n = (days.get(r?.day) || 0) + 1; if (n > 100000) fail('1日分の記録が多すぎます。'); days.set(r?.day, n); }
  }
  const basic = r => {
    if (!r || !/^c\d+$/.test(r.store) || typeof r.rate !== 'string' || !/^\d+(?:\.\d+)?$/.test(r.rate) ||
        typeof r.machine !== 'string' || !r.machine.trim() || r.machine.length > 200) fail('店舗・貸玉・機種名が不正です。');
    return { store: r.store, rate: r.rate, machine: r.machine.trim() };
  };
  const machines = raw.machines.map(m => {
    const base = basic(m), external = ['anaslo','site777','daidata'].includes(m.source_site) && m.url == null;
    const url = external ? null : sameStore(m.url, base.store);
    if ((!external && (!url.pathname.endsWith('nc-v05-011.php') || url.searchParams.get('bai') !== base.rate ||
        (url.searchParams.has('cd_ps') && url.searchParams.get('cd_ps') !== '2'))) ||
        (m.expected_count !== null && (!integer(m.expected_count) || m.expected_count < 1 || m.expected_count > 5000))) fail('機種情報が不正です。');
    if (m.machine_type != null && !['normal', 'other'].includes(m.machine_type)) fail('機種タイプが不正です。');
    return { ...base, url: url?.href ?? null, expected_count: m.expected_count, machine_type: m.machine_type ?? null,
      ...(external ? {source_site: m.source_site} : {}) };
  });
  const records = raw.records.map(r => {
    const base = basic(r), anaslo = r.source_site === 'anaslo', site777 = r.source_site === 'site777', daidata = r.source_site === 'daidata', external = anaslo || site777 || daidata;
    const url = external ? null : sameStore(r.detail_url, base.store);
    if (!integer(r.rack) || r.rack < 1 || !validDay(r.day) || (!external && (!url.pathname.endsWith('nc-v06-001.php') ||
        url.searchParams.get('cd_dai') !== String(r.rack) || url.hash !== `#${r.day.replaceAll('-', '')}`))) fail('台番号・営業日・リンクが一致しません。');
    if (anaslo) validateAnasloRecord(r);
    if (site777) validateSite777Record(r);
    if (daidata) validateDaidataRecord(r);
    for (const k of (site777 || daidata) ? ['bb','rb','games'] : external ? ['bb', 'rb', 'at_art', 'games'] : ['bb', 'rb', 'at_art', 'games', 'my']) if (!integer(r[k])) fail('台の数値が不正です。');
    if (r.net_medals != null && (!Number.isSafeInteger(r.net_medals) || Math.abs(r.net_medals) > 1000000)) fail('差枚の数値が不正です。');
    if (r.net_estimate != null && !(anaslo ? validNetEstimate(r.net_estimate) : daidata ? validDaidataNetEstimate(r.net_estimate) : site777 && validSite777NetEstimate(r.net_estimate))) fail('推定差枚の形式が不正です。');
    let graph = null;
    if (r.graph != null) {
      const g = r.graph;
      if (!['overview', 'daily'].includes(g.kind) || !Number.isFinite(g.zero_y) || !Array.isArray(g.points) || g.points.length < 2 || g.points.length > 50000 ||
          g.points.some((p, i) => !Array.isArray(p) || p.length !== 2 || p.some(v => !Number.isFinite(v) || Math.abs(v) > 1e7) || (i && p[0] < g.points[i - 1][0]))) fail('保存グラフが不正です。');
      graph = { kind: g.kind, zero_y: g.zero_y, points: g.points.map(p => [...p]) };
    }
    if (r.observed_at != null && (typeof r.observed_at !== 'string' || !Number.isFinite(Date.parse(r.observed_at)))) fail('更新時刻が不正です。');
    const netCapture = validateNetCapture(r.net_capture);
    if (netCapture?.probe && (netCapture.probe.rack !== r.rack || !netCapture.probe.numbers.some(n => n.day===r.day &&
        ['bb','rb','at_art','games','my'].every(k => n[k]===r[k])))) fail('差枚の取得診断と台の数値が一致しません。');
    return { ...base, rack: r.rack, day: r.day, bb: r.bb, rb: r.rb, at_art: r.at_art, games: r.games, my: r.my,
      detail_url: url?.href ?? null, observed_at: r.observed_at ?? null, graph,
      ...(external ? {source_site:r.source_site, source_url:r.source_url, source_sha256:r.source_sha256,
        source_machine:r.source_machine, source_graph:r.source_graph,
        ...(anaslo ? {source_probabilities:r.source_probabilities} : {})} : {}),
      ...((site777 || daidata) ? {source_day_label:r.source_day_label, source_captured_at:r.source_captured_at} : {}),
      ...(external ? {net_medals:null} : r.net_medals == null ? {} : {net_medals: r.net_medals}),
      ...(external && r.net_estimate != null ? {net_estimate: {value: r.net_estimate.value, sure: r.net_estimate.sure, method: r.net_estimate.method}} : {}),
      ...(netCapture ? {net_capture:netCapture} : {}) };
  });
  if (new Set(machines.map(machineKey)).size !== machines.length || new Set(records.map(recordKey)).size !== records.length) fail('同じ機種・台が重複しています。');
  const known = new Set(machines.map(machineKey));
  if (records.some(r => !known.has(machineKey(r)))) fail('台に対応する機種情報がありません。');
  trimNetProbes(records);
  const dateEvents = validateDateEvents(raw.date_events, raw.suffix_events);
  if (raw.history_days != null && (!Array.isArray(raw.history_days) || !raw.history_days.every(validDay) ||
      new Set(raw.history_days).size !== raw.history_days.length)) fail('履歴の日付一覧が不正です。');
  const syncStatus = mergeSyncStatus(raw.sync_status,makeSyncWrite(raw.source,raw.exported_at,records));
  return { format: FORMAT, version: 1, machines, records, ...(syncStatus ? {sync_status:syncStatus} : {}), ...(raw.history === true ? {history: true} : {}),
    ...(raw.history_days ? {history_days: raw.history_days} : {}),
    ...(dateEvents.length ? {date_events:dateEvents} : {}) };
}

export function mergeData(stored, incoming) {
  const old = validateData(stored), fresh = validateData(incoming);
  const machines = new Map(old.machines.map(m => [machineKey(m), m]));
  for (const m of fresh.machines) {
    const previous = machines.get(machineKey(m));
    if (previous && ['anaslo','site777','daidata'].includes(m.source_site)) continue;
    machines.set(machineKey(m), { ...m, expected_count: m.expected_count ?? previous?.expected_count ?? null,
      machine_type: m.machine_type ?? previous?.machine_type ?? null });
  }
  const completeDays = new Set(fresh.history_days || []), freshKeys = new Set(fresh.records.map(recordKey));
  const records = new Map(old.records.filter(r => !completeDays.has(r.day) || freshKeys.has(recordKey(r))).map(r => [recordKey(r), r]));
  const rackDayKey = r => JSON.stringify([r.store, r.rate, r.rack, r.day]);
  // 台・日 → Map(記録の鍵 → 記録)。補完と正規記録・サイトセブン/台データオンライン更新の衝突を、機種名の表記違いや取り込み順によらず同じ規則で解決する。
  const occupied = new Map();
  for (const [key, r] of records) {
    const id = rackDayKey(r);
    if (!occupied.has(id)) occupied.set(id, new Map());
    occupied.get(id).set(key, r);
  }
  for (const r of fresh.records) {
    const key = recordKey(r);
    const id = rackDayKey(r);
    let occupants = occupied.get(id);
    if (!occupants) { occupants = new Map(); occupied.set(id, occupants); }
    const isSupplement = ['anaslo', 'site777', 'daidata'].includes(r.source_site);
    // 正規記録は同じ店・貸玉・営業日・台番号の補完記録（別表記を含む）を置き換える。正規記録同士の別名衝突は自動削除しない。
    // サイトセブン・台データオンラインはアナスロまたは確定前記録だけを置き換え、正規記録・確定済み記録は置き換えない。
    if (!isSupplement) {
      for (const [oldKey, oldRec] of [...occupants]) {
        if (['anaslo', 'site777', 'daidata'].includes(oldRec.source_site) && oldKey !== key) {
          records.delete(oldKey);
          occupants.delete(oldKey);
        }
      }
    } else if (r.source_site === 'site777' || r.source_site === 'daidata') {
      const blocked = [...occupants.values()].some(oldRec => oldRec.source_site !== 'anaslo' && !site777Supersedes(oldRec, r));
      if (!blocked) {
        const prior = occupants.get(key);
        // 原グラフ（画像またはSVG）とゼロ線が一致する簡略曲線だけ、既存の詳しい点列を保つ。不明の曲線は不明のままにする。
        const keepGraph = prior?.source_site === r.source_site && prior.graph && r.graph &&
          ((r.source_site === 'site777' && prior.source_graph?.image_sha256 === r.source_graph?.image_sha256) ||
           (r.source_site === 'daidata' && prior.source_graph?.svg_sha256 === r.source_graph?.svg_sha256)) &&
          prior.graph.zero_y === r.graph.zero_y && prior.graph.points.length > r.graph.points.length;
        for (const oldKey of occupants.keys()) {
          if (oldKey !== key) records.delete(oldKey);
        }
        occupants.clear();
        const saved = keepGraph ? {...r, graph: prior.graph} : r;
        records.set(key, saved);
        occupants.set(key, saved);
        continue;
      }
    }
    const previous = records.get(key);
    if (isSupplement && occupants.size) {
      // 既にある台・日は補完で上書きしない。ただし同じアナスロのページの補完に、後で推定差枚を付けたときは
      // 推定差枚だけ移す（PC _merge・Android _merge と同じ、2026-11-06）。
      if (r.source_site==='anaslo' && previous?.source_site === 'anaslo' && r.net_estimate && r.source_sha256 === previous.source_sha256 &&
          JSON.stringify(r.net_estimate) !== JSON.stringify(previous.net_estimate ?? null)) {
        const updated = {...previous, net_estimate: r.net_estimate};
        records.set(key, updated);
        occupants.set(key, updated);
      }
      // サイトセブンは同じ表・同じグラフ画像から後で付けた推定差枚だけ移す（PC・Android と同じ、2026-11-07）。
      if (r.source_site==='site777' && previous?.source_site === 'site777' && r.net_estimate && r.source_sha256 === previous.source_sha256 &&
          r.source_graph?.image_sha256 === previous.source_graph?.image_sha256 &&
          !(previous.net_estimate?.method === site777EstimateMethod && r.net_estimate.method === site777LegacyEstimateMethod) &&
          JSON.stringify(r.net_estimate) !== JSON.stringify(previous.net_estimate ?? null)) {
        const updated = {...previous, net_estimate: r.net_estimate};
        records.set(key, updated);
        occupants.set(key, updated);
      }
      continue;
    }
    if (!previous) { records.set(key, r); occupants.set(key, r); continue; }
    if (['anaslo','site777','daidata'].includes(previous.source_site) && !isSupplement) { records.set(key, r); occupants.set(key, r); continue; }
    const sameNumbers = ['bb', 'rb', 'at_art', 'games', 'my'].every(k => previous[k] === r[k]);
    const oldTime = Date.parse(previous.observed_at), newTime = Date.parse(r.observed_at);
    const older = Number.isFinite(oldTime) && Number.isFinite(newTime)
      ? newTime < oldTime : r.games < previous.games;
    if (older && !sameNumbers) { occupants.set(key, previous); continue; }
    const preferred = older ? previous : r;
    let graph = preferred.graph;
    if (sameNumbers) {
      const alternate = older ? r : previous;
      graph = preferred.graph?.kind === 'daily' ? preferred.graph
        : alternate.graph?.kind === 'daily' ? alternate.graph : preferred.graph ?? alternate.graph;
    }
    const alternate = older ? r : previous;
    const netCapture = mergeNetCapture(preferred,alternate,sameNumbers);
    const saved = { ...preferred, graph, ...(netCapture ? {net_capture:netCapture} : {}),
      ...(sameNumbers && preferred.net_medals == null && alternate.net_medals != null ? {net_medals:alternate.net_medals} : {}) };
    records.set(key, saved);
    occupants.set(key, saved);
  }
  // Events are independent of machine/rack data. A removal is retained as a dated
  // null name so an older backup cannot bring the event back.
  return validateData({ ...emptyData(), ...(old.history || fresh.history ? {history: true} : {}), machines: [...machines.values()], records: [...records.values()],
    sync_status:mergeSyncStatus(old.sync_status,fresh.sync_status),
    ...(old.history_days || fresh.history_days ? {history_days: [...new Set([...(old.history_days || []), ...(fresh.history_days || [])])]} : {}),
    date_events:mergeDateEvents(old.date_events, fresh.date_events) });
}

/** ブラウザの補完は既存の同じ台・日・数値の欠測差枚だけ。記録の追加や上書きを行わない。 */
export function mergeNetSupplement(stored, incoming, report = {}) {
  const old=validateData(stored), fresh=validateData(incoming), records=new Map(old.records.map(r=>[recordKey(r),r]));
  for(const key of ['applied','unmatched','mismatched','known']) if (report[key]==null) report[key]=0;
  for (const value of fresh.records.filter(r=>r.net_medals!=null)) {
    const key=recordKey(value),r=records.get(key);
    if (!r) {report.unmatched++;continue;}
    if (['anaslo','site777','daidata'].includes(r.source_site) || ['anaslo','site777','daidata'].includes(value.source_site) || !['bb','rb','at_art','games','my'].every(k=>r[k]===value[k])) {report.mismatched++;continue;}
    if (r.net_medals!=null) {report.known++;continue;}
    report.applied++;
    records.set(key,{...r,net_medals:value.net_medals,...(value.net_capture ? {net_capture:value.net_capture} : {})});
  }
  return validateData({...old,records:[...records.values()],sync_status:mergeSyncStatus(old.sync_status,fresh.sync_status)});
}

/** 沖ドキ（「沖ドキ」「オキドキ」、半角も）は取り込みの対象外（メルヘンと同じ約束）。 */
export const isExcludedMachine = name => /沖ドキ|オキドキ/.test(String(name ?? '').normalize('NFKC'));

/** 当たりが1回もない台（BB・RB・AT/ARTがすべて0、0回転を含む）。サイトセブン補完など at_art=null はAT当たりの可能性があるため除外。 */
export const noHits = r => r.bb === 0 && r.rb === 0 && r.at_art === 0;

/** 台別7日分を取りに行かない台（2026-11-05）：当たり0回の台と、500G以下の台（採点の MIN_SCORED_GAMES と同じ。PC・Androidと同じ）。 */
export const skipsRackPage = r => noHits(r) || (Number.isInteger(r.games) && r.games <= 500);

export function progress(data, machine, day) {
  const records = data.records.filter(r => machineKey(r) === machineKey(machine) && r.day === day).sort((a, b) => a.rack - b.rack);
  const pending = records.filter(r => r.graph?.kind !== 'daily' && !skipsRackPage(r));
  return { records, pending, complete: machine.expected_count !== null && records.length === machine.expected_count };
}
