const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8').replace(
  'window.addEventListener("DOMContentLoaded", initAuth);',
  `globalThis.app = {
    S, confirmSkuPicker, executeCommandCode, handleSkuScan, receiptSkuPending,
    replaceSave(handler) { saveCurrentGoods = handler; },
  };`,
);

function setup(resolve) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      const closeListeners = new Set();
      elements.set(id, {
        open: false,
        textContent: '',
        value: '',
        addEventListener(event, listener) { if (event === 'close') closeListeners.add(listener); },
        removeEventListener(event, listener) { if (event === 'close') closeListeners.delete(listener); },
        querySelector() { return null; },
        focus() {},
        showModal() { this.open = true; },
        close() {
          this.open = false;
          for (const listener of closeListeners) listener();
        },
      });
    }
    return elements.get(id);
  };
  const requests = [];
  const context = {
    document: { getElementById: element },
    CamHub: { beep() {}, setOverlay() {} },
    fetch: async (route, options) => {
      const body = JSON.parse(options.body);
      requests.push({ route, ...body });
      return { json: () => resolve(body, route) };
    },
  };
  vm.runInNewContext(app, context, { filename: 'web/app.js' });
  const ui = context.app;
  ui.S.trackingNo = 'PARCEL-1';
  ui.S.ownerCoId = 10;
  ui.S.ownerName = 'Owner';
  return { ...ui, element, requests };
}

const sku = (skuId, goodQty = 0, defectiveQty = 0) => ({ skuId, goodQty, defectiveQty });
const catalog = (...ids) => ({ ok: true, mode: 'candidates', candidates: ids.map((sku_id) => ({ sku_id })) });
const exact = (...ids) => ({ ok: true, mode: 'exact', items: ids.map((skuId) => sku(skuId)) });
const command = (overrides = {}) => ({ code: 'CMD', items: [sku('A', 2, 1), sku('B', 3, 0)], ...overrides });

function quantities(S) {
  return Array.from(S.items, ({ skuId, goodQty, defectiveQty }) => [skuId, goodQty, defectiveQty]);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('overlapping ordinary scans are applied in arrival order', async () => {
  const first = deferred();
  const ui = setup(({ code }) => code === 'A' ? first.promise : exact(code));
  const firstScan = ui.handleSkuScan('A');
  const secondScan = ui.handleSkuScan('B');
  await Promise.resolve();
  assert.deepEqual(ui.requests.map(({ code }) => code), ['A']);
  assert.equal(ui.receiptSkuPending(), true);
  first.resolve(exact('A'));
  await Promise.all([firstScan, secondScan]);
  assert.deepEqual(ui.requests.map(({ code }) => code), ['A', 'B']);
  assert.deepEqual(quantities(ui.S), [['A', 1, 0], ['B', 1, 0]]);
  assert.equal(ui.receiptSkuPending(), false);
});

test('ordinary scans queued behind an ambiguous barcode resume after the selected SKU is added', async () => {
  const ui = setup(({ code }, route) => {
    if (route === '/api/sku/query') return { ok: true, items: [sku('B')] };
    return code === 'COMMON' ? catalog('A', 'B') : exact(code);
  });
  const first = ui.handleSkuScan('COMMON');
  const second = ui.handleSkuScan('C');
  await first;
  ui.S.pickerSelected.add('B');
  await ui.confirmSkuPicker();
  await second;
  assert.deepEqual(quantities(ui.S), [['B', 1, 0], ['C', 1, 0]]);
  assert.equal(ui.receiptSkuPending(), false);
});

test('queued scans wait for ambiguous selection and are discarded when the parcel changes', async () => {
  const ui = setup(({ code }) => code === 'COMMON' ? catalog('A', 'B') : exact(code));
  const firstScan = ui.handleSkuScan('COMMON');
  const secondScan = ui.handleSkuScan('C');
  await firstScan;
  assert.equal(ui.element('sku-modal').open, true);
  assert.equal(ui.receiptSkuPending(), true);
  assert.deepEqual(ui.requests.map(({ code }) => code), ['COMMON']);
  ui.S.parcelVersion++;
  ui.S.trackingNo = 'PARCEL-2';
  ui.element('sku-modal').close();
  await secondScan;
  assert.deepEqual(ui.requests.map(({ code }) => code), ['COMMON']);
  assert.deepEqual(quantities(ui.S), []);
});

test('a shared barcode requires an explicit choice even with one local match', async () => {
  const ui = setup((body, route) => {
    if (route === '/api/sku/resolve') return catalog('A', 'B');
    return { ok: true, items: [sku('B')] };
  });
  ui.S.items = [{ ...sku('A', 4, 2), skuCode: 'COMMON' }];

  await ui.handleSkuScan('COMMON');
  assert.deepEqual(quantities(ui.S), [['A', 4, 2]]);
  assert.equal(ui.element('sku-modal').open, true);
  assert.match(ui.element('sku-modal-tbody').innerHTML, /type="radio"/);
  assert.equal(ui.requests[0].route, '/api/sku/resolve');

  await ui.confirmSkuPicker();
  assert.deepEqual(quantities(ui.S), [['A', 4, 2]]);
  ui.S.pickerSelected.add('B');
  await ui.confirmSkuPicker();
  assert.deepEqual(quantities(ui.S), [['A', 4, 2], ['B', 1, 0]]);
  assert.equal(ui.element('sku-modal').open, false);
});

test('multiple local SKU matches remain selectable after a single server match', async () => {
  const ui = setup(() => exact('A'));
  ui.S.items = [
    { ...sku('A', 2), skuCode: 'COMMON,OTHER' },
    { ...sku('B', 3), skuCodes: ['COMMON'] },
  ];
  await ui.handleSkuScan('common');
  assert.deepEqual(quantities(ui.S), [['A', 2, 0], ['B', 3, 0]]);
  assert.deepEqual(Array.from(ui.S.pickerRows, (row) => row.sku_id), ['A', 'B']);
  ui.S.pickerSelected.add('B');
  await ui.confirmSkuPicker();
  assert.deepEqual(quantities(ui.S), [['A', 2, 0], ['B', 4, 0]]);
});

test('locally ambiguous barcode remains selectable when the catalog is unavailable', async () => {
  const ui = setup(() => { throw new Error('offline'); });
  ui.S.items = [
    { ...sku('A', 2), skuCode: 'COMMON' },
    { ...sku('B', 3), skuCode: 'COMMON' },
  ];
  await ui.handleSkuScan('COMMON');
  assert.deepEqual(quantities(ui.S), [['A', 2, 0], ['B', 3, 0]]);
  assert.deepEqual(Array.from(ui.S.pickerRows, (row) => row.sku_id), ['A', 'B']);
});

test('a failed multi-item command commits no quantities and can be retried', async () => {
  let ambiguous = true;
  const ui = setup(({ code }) => code === 'B' && ambiguous ? catalog('B', 'C') : exact(code));
  ui.S.items = [sku('A', 4, 5)];

  await ui.executeCommandCode(command());
  assert.deepEqual(quantities(ui.S), [['A', 4, 5]]);
  assert.equal(ui.receiptSkuPending(), false);
  assert.match(ui.element('scan-flash').textContent, /未唯一匹配/);

  ambiguous = false;
  await ui.executeCommandCode(command());
  assert.deepEqual(quantities(ui.S), [['A', 6, 6], ['B', 3, 0]]);
});

test('command resolution is invalidated by a parcel switch and does not cross into the new parcel', async () => {
  const secondItem = deferred();
  const resolvingSecondItem = deferred();
  const ui = setup(({ code }) => {
    if (code === 'A') return exact('A');
    resolvingSecondItem.resolve();
    return secondItem.promise;
  });
  ui.S.items = [sku('A', 4, 5)];
  const previousItems = ui.S.items;
  const pending = ui.executeCommandCode(command());
  await resolvingSecondItem.promise;
  assert.equal(ui.receiptSkuPending(), true);
  assert.deepEqual(quantities(ui.S), [['A', 4, 5]]);

  ui.S.parcelVersion++;
  ui.S.trackingNo = 'PARCEL-2';
  ui.S.items = [sku('A', 1)];
  secondItem.resolve(exact('B'));
  await pending;
  assert.deepEqual(quantities({ items: previousItems }), [['A', 4, 5]]);
  assert.deepEqual(quantities(ui.S), [['A', 1, 0]]);
  assert.equal(ui.receiptSkuPending(), false);
});

test('picker confirmation cannot update a replacement parcel after awaiting item details', async () => {
  const details = deferred();
  const ui = setup((body, route) => route === '/api/sku/resolve' ? catalog('A', 'B') : details.promise);
  await ui.handleSkuScan('COMMON');
  ui.S.pickerSelected.add('A');
  const pending = ui.confirmSkuPicker();
  ui.S.parcelVersion++;
  ui.S.trackingNo = 'PARCEL-2';
  ui.S.items = [sku('N', 1)];
  ui.element('sku-modal').close();
  details.resolve({ ok: true, items: [sku('A')] });
  await pending;
  assert.deepEqual(quantities(ui.S), [['N', 1, 0]]);
});

test('a repeated auto-save command after a save failure does not reapply quantities', async () => {
  const ui = setup(({ code }) => exact(code));
  let attempts = 0;
  ui.replaceSave(async () => {
    attempts++;
    ui.S.parcelVersion++;
    ui.element('scan-flash').textContent = '入库提交失败';
    return false;
  });
  await ui.executeCommandCode(command({ auto_save: true }));
  assert.match(ui.element('scan-flash').textContent, /入库提交失败.*Ctrl\+Enter/);
  await ui.executeCommandCode(command({ auto_save: true }));
  assert.deepEqual(quantities(ui.S), [['A', 2, 1], ['B', 3, 0]]);
  assert.equal(attempts, 1);
});


test('an unknown auto-save outcome keeps the verification warning and freezes command quantities', async () => {
  const ui = setup(({ code }) => exact(code));
  ui.replaceSave(async () => {
    ui.S.saveOutcomeUnknown = true;
    ui.element('scan-flash').textContent = '入库结果尚未确认，请先到聚水潭核对';
    return false;
  });
  await ui.executeCommandCode(command({ auto_save: true }));
  assert.equal(ui.element('scan-flash').textContent, '入库结果尚未确认，请先到聚水潭核对');
  await ui.executeCommandCode(command({ auto_save: true, code: 'OTHER' }));
  assert.deepEqual(quantities(ui.S), [['A', 2, 1], ['B', 3, 0]]);
  assert.match(ui.element('scan-flash').textContent, /请先到聚水潭核对/);
});
