const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8').replace(
  'window.addEventListener("DOMContentLoaded", initAuth);',
  'globalThis.app = { S, bindAppEvents, handleTrackingScan, onOwnerChanged, resetCurrentParcel, saveCurrentGoods };',
);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function setup({ lookup, save, beforeStart, autoRecord = true, autoStop = true } = {}) {
  function eventTarget() {
    const events = new Map();
    return {
      addEventListener(name, handler) { events.set(name, handler); },
      dispatch(name, init = {}) { return events.get(name)?.({ preventDefault() {}, ...init }); },
    };
  }
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        ...eventTarget(),
        hidden: false,
        disabled: false,
        open: false,
        checked: false,
        value: '',
        classList: { toggle() {} },
        select() {},
        focus() {},
        close() { this.open = false; },
      });
    }
    return elements.get(id);
  };
  const owners = [
    { coId: 2147483647, coName: 'All owners' },
    { coId: 10, coName: 'Owner A' },
    { coId: 20, coName: 'Owner B' },
  ];
  element('owner-select').options = owners.map(({ coId }) => ({ value: String(coId) }));
  element('owner-select').value = '10';
  const requests = [];
  const recordings = [];
  const overlay = {};
  let active = null;
  let stopError;
  const camera = {
    state: { settings: { auto_record: autoRecord, auto_stop_on_save: autoStop } },
    beep() {},
    setOverlay(patch) { Object.assign(overlay, patch); },
    isReady() { return true; },
    isRecording() { return Boolean(active); },
    activeVideoId(meta) {
      if (meta && (active?.tracking_no !== meta.tracking_no || active?.owner_co_id !== meta.owner_co_id)) return null;
      return active?.id ?? null;
    },
    async startRecording(meta) {
      await beforeStart?.(meta);
      active = { ...meta, id: recordings.length + 1 };
      recordings.push(active);
      return active.id;
    },
    async stopRecording({ video_id } = {}) {
      if (!active || (video_id && active.id !== video_id)) return null;
      const { id } = active;
      active = null;
      if (stopError) throw stopError;
      return id;
    },
    async cancelRecording({ video_id }) { return Boolean(await this.stopRecording({ video_id })); },
  };
  const context = {
    document: { getElementById: element, querySelectorAll() { return []; } },
    window: eventTarget(),
    CamHub: camera,
    fetch: async (route, opt) => {
      const body = opt.body ? JSON.parse(opt.body) : null;
      requests.push({ route, body });
      return {
        json: () => {
          if (route === '/api/scan/tracking') return lookup?.(body) ?? matched(body.owner_co_id);
          if (route === '/api/scan/save') return save?.(body) ?? { ok: true, result: {}, receipt_id: 5 };
          return { ok: true };
        },
      };
    },
  };
  vm.runInNewContext(appSource, context, { filename: 'web/app.js' });
  const ui = context.app;
  ui.S.user = { uid: 1 };
  ui.S.partners = owners;
  ui.S.ownerCoId = 10;
  ui.S.ownerName = 'Owner A';
  ui.bindAppEvents();

  return {
    ...ui, element, requests, recordings, overlay, camera, window: context.window,
    async chooseOwner(coId) {
      element('owner-select').value = String(coId);
      await ui.onOwnerChanged();
    },
    failStop() { stopError = new Error('camera offline'); },
  };
}

function matched(ownerCoId) {
  return {
    ok: true,
    matched: true,
    list: [{ ownerCoId, order: { oId: 567, soId: 'WEB-1' }, items: [{ skuId: 'SKU-A', currentQty: 1 }] }],
  };
}

const noInfo = { ok: true, matched: false };
const saves = (ui) => ui.requests.filter(({ route }) => route === '/api/scan/save');

test('a stale tracking result cannot restore an older parcel after a failed new lookup', async () => {
  const slowLookup = deferred();
  const ui = setup({ lookup: ({ tracking_no }) => {
    if (tracking_no === 'SLOW') return slowLookup.promise;
    if (tracking_no === 'FAILED') return { ok: false, msg: 'no connection' };
    return matched(10);
  } });
  await ui.handleTrackingScan('ORIGINAL');
  assert.ok(ui.camera.activeVideoId());

  const older = ui.handleTrackingScan('SLOW');
  await ui.handleTrackingScan('FAILED');
  slowLookup.resolve(matched(20));
  await older;

  assert.equal(ui.S.trackingNo, '');
  assert.equal(ui.S.items.length, 0);
  assert.equal(ui.S.ownerCoId, 10);
  assert.equal(ui.camera.activeVideoId(), null);
  assert.equal(ui.recordings.length, 1);
  assert.equal(ui.overlay.tracking, '');
  assert.match(ui.element('scan-flash').textContent, /no connection/);
  assert.equal(await ui.saveCurrentGoods(), false);
  assert.equal(saves(ui).length, 0);
});

test('a second lookup retains the selected search scope during a pending automatic owner selection', async () => {
  const firstStart = deferred();
  const firstStartEntered = deferred();
  const ui = setup({
    lookup: ({ tracking_no }) => matched(tracking_no === 'FIRST' ? 10 : 20),
    beforeStart: ({ tracking_no }) => {
      if (tracking_no !== 'FIRST') return;
      firstStartEntered.resolve();
      return firstStart.promise;
    },
  });
  await ui.chooseOwner(2147483647);
  const first = ui.handleTrackingScan('FIRST');
  await firstStartEntered.promise;
  const second = ui.handleTrackingScan('SECOND');
  firstStart.resolve();
  await Promise.all([first, second]);

  const lookups = ui.requests.filter(({ route }) => route === '/api/scan/tracking');
  assert.deepEqual(lookups.map(({ body }) => body.owner_co_id), [2147483647, 2147483647]);
  assert.equal(ui.S.trackingNo, 'SECOND');
  assert.equal(ui.S.ownerCoId, 20);
  assert.equal(ui.overlay.tracking, 'SECOND');
  assert.equal(ui.camera.activeVideoId({ tracking_no: 'SECOND', owner_co_id: 20 }), 2);
});

test('a matched owner change clears stale order data, while all-owner no-info can select a concrete owner', async () => {
  const ui = setup({ lookup: ({ tracking_no }) => tracking_no === 'MATCH' ? matched(10) : noInfo });
  await ui.chooseOwner(2147483647);
  await ui.handleTrackingScan('MATCH');
  assert.equal(ui.recordings[0].owner_co_id, 10);
  assert.equal(ui.S.orderMeta.oId, 567);
  await ui.chooseOwner(20);
  assert.equal(ui.S.trackingNo, '');
  assert.equal(ui.S.orderMeta, null);
  assert.equal(ui.S.items.length, 0);
  assert.equal(await ui.saveCurrentGoods(), false);

  await ui.chooseOwner(2147483647);
  await ui.handleTrackingScan('NOINFO');
  assert.equal(ui.camera.activeVideoId(), null);
  await ui.chooseOwner(20);
  assert.equal(ui.S.trackingNo, 'NOINFO');
  assert.equal(ui.S.isInfoOrder, false);
  assert.equal(ui.camera.activeVideoId({ tracking_no: 'NOINFO', owner_co_id: 20 }), 2);
});

test('manual stop retains the correct evidence and Ctrl+Enter cannot duplicate a pending save', async () => {
  const saved = deferred();
  const ui = setup({ save: () => saved.promise });
  await ui.handleTrackingScan('MATCH');
  await ui.element('btn-top-stop-rec').dispatch('click');
  assert.equal(ui.camera.activeVideoId(), null);
  assert.equal(ui.S.parcelVideoId, 1);

  ui.element('scan-input').value = 'OTHER';
  const shortcut = { key: 'Enter', ctrlKey: true };
  await ui.element('scan-input').dispatch('keydown', shortcut);
  ui.window.dispatch('keydown', shortcut);
  const duplicateClick = ui.element('btn-save-goods').dispatch('click');
  await ui.resetCurrentParcel();
  await ui.handleTrackingScan('OTHER');
  assert.equal(await duplicateClick, false);
  assert.equal(ui.S.trackingNo, 'MATCH');
  assert.equal(saves(ui).length, 1);
  assert.equal(saves(ui)[0].body.video_id, 1);
  assert.equal(ui.requests.filter(({ route }) => route === '/api/scan/tracking').length, 1);

  saved.resolve({ ok: true, result: { asIds: [108] }, receipt_id: 10 });
  while (ui.S.parcelBusy) await new Promise(setImmediate);
  assert.equal(ui.S.trackingNo, '');
  assert.equal(ui.S.parcelVideoId, null);
});

test('a confirmed receipt stays successful even when local persistence and recording finish report warnings', async () => {
  const ui = setup({ save: () => ({ ok: true, result: { ioIds: [77] }, receipt_id: null, warning: 'local record unavailable' }) });
  await ui.handleTrackingScan('MATCH');
  ui.failStop();

  assert.equal(await ui.saveCurrentGoods(), true);
  assert.equal(ui.S.trackingNo, '');
  assert.match(ui.element('scan-flash').textContent, /入库成功.*77.*local record unavailable.*camera offline/);
  await ui.saveCurrentGoods();
  assert.equal(saves(ui).length, 1);
});

test('an unknown submission is gated against another POST while preserving the active parcel', async () => {
  const ui = setup({ save: () => ({ ok: false, outcome_unknown: true, msg: '请勿直接重试' }) });
  await ui.handleTrackingScan('MATCH');
  assert.equal(await ui.saveCurrentGoods(), false);
  assert.equal(ui.element('btn-save-goods').disabled, true);
  assert.equal(ui.S.trackingNo, 'MATCH');
  assert.equal(await ui.saveCurrentGoods(), false);
  assert.equal(saves(ui).length, 1);
  assert.match(ui.element('scan-flash').textContent, /请勿直接重试/);
});

test('a lost or malformed save response requires upstream verification before another submission', async () => {
  for (const save of [() => { throw new Error('connection lost'); }, () => ({ unexpected: true })]) {
    const ui = setup({ save });
    await ui.handleTrackingScan('MATCH');
    assert.equal(await ui.saveCurrentGoods(), false);
    assert.equal(ui.S.saveOutcomeUnknown, true);
    assert.match(ui.element('scan-flash').textContent, /请先到聚水潭核对/);
    assert.equal(await ui.saveCurrentGoods(), false);
    assert.equal(saves(ui).length, 1);
  }
});
