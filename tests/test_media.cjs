const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const cameraScript = fs.readFileSync(path.join(__dirname, '../web/camera.js'), 'utf8');
const parcel = (tracking_no) => ({ tracking_no, owner_co_id: 1 });

function setup(reply) {
  const requests = [];
  const notifications = [];
  let nextId = 0;
  class Recorder extends EventTarget {
    static isTypeSupported() { return true; }
    state = 'inactive';
    start() { this.state = 'recording'; }
    emitChunk(data) {
      this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob([data]) }));
    }
    stop() {
      this.state = 'inactive';
      queueMicrotask(() => {
        this.emitChunk('final');
        this.dispatchEvent(new Event('stop'));
      });
    }
  }
  const ctx = {
    save() {}, fillRect() {}, translate() {}, drawImage() {}, restore() {}, fillText() {},
    measureText() { return { width: 10 }; },
  };
  const stream = {
    active: true,
    getTracks() { return [Object.assign(new EventTarget(), { stop() {} })]; },
  };
  const canvas = {
    getContext() { return ctx; },
    captureStream() { return stream; },
  };
  const context = {
    window: {
      MediaRecorder: Recorder,
      dispatchEvent(event) { notifications.push(event.detail); },
    },
    navigator: { mediaDevices: { async getUserMedia() { return stream; } } },
    document: {
      getElementById(id) { return id === 'cam-canvas' ? canvas : null; },
      createElement() { return { readyState: 4, async play() {} }; },
    },
    MediaRecorder: Recorder,
    AbortSignal,
    CustomEvent: class {
      constructor(_type, { detail }) { this.detail = detail; }
    },
    setInterval() {},
    clearInterval() {},
    async fetch(path, options) {
      const url = new URL(path, 'http://localhost');
      const chunk = url.pathname === '/api/video/chunk';
      const body = chunk ? options.body : JSON.parse(options.body);
      requests.push({ url, body });
      const overridden = await reply?.(url, body);
      if (overridden) return overridden;
      let result;
      if (url.pathname === '/api/video/start') {
        result = { id: ++nextId };
      } else if (chunk) {
        result = { id: Number(url.searchParams.get('id')), size_bytes: Number(url.searchParams.get('offset')) + body.size };
      } else if (url.pathname === '/api/video/finish') {
        result = { id: body.id, status: body.interrupted ? 'interrupted' : 'saved', recorded_size_bytes: body.expected_size_bytes };
      }
      return { ok: true, json: async () => ({ ok: true, ...result }) };
    },
  };
  vm.runInNewContext(cameraScript, context, { filename: 'web/camera.js' });
  return { camera: context.window.CamHub, requests, notifications };
}

test('a new parcel waits for the last uploaded chunk and confirmed finish', async () => {
  let releaseFinal;
  const finalGate = new Promise((resolve) => { releaseFinal = resolve; });
  let chunkStarted;
  const startedUploading = new Promise((resolve) => { chunkStarted = resolve; });
  const { camera, requests } = setup(async (url) => {
    if (url.pathname === '/api/video/chunk' && url.searchParams.get('id') === '1') {
      chunkStarted();
      await finalGate;
    }
  });
  assert.equal(await camera.startRecording(parcel('A')), 1);
  const switching = camera.startRecording(parcel('B'));
  await startedUploading;
  assert.deepEqual(requests.map(({ url }) => url.pathname), ['/api/video/start', '/api/video/chunk']);
  releaseFinal();
  assert.equal(await switching, 2);
  assert.deepEqual(requests.map(({ url }) => url.pathname), [
    '/api/video/start', '/api/video/chunk', '/api/video/finish', '/api/video/start',
  ]);
  assert.equal(requests[2].body.expected_size_bytes, 5);
  assert.equal(camera.activeVideoId(parcel('A')), null);
  assert.equal(camera.activeVideoId(parcel('B')), 2);
  assert.equal(await camera.stopRecording({ video_id: 1 }), null);
  assert.equal(await camera.stopRecording({ video_id: 2 }), 2);
});

test('a failed final upload is surfaced and preserves available evidence', async () => {
  const { camera, requests } = setup((url) => {
    if (url.pathname === '/api/video/chunk' && url.searchParams.get('offset') === '6') {
      return { ok: false, json: async () => ({ ok: true, size_bytes: 11, id: 1 }) };
    }
  });
  await camera.startRecording(parcel('A'));
  camera.state.recording.recorder.emitChunk('prefix');
  await assert.rejects(camera.stopRecording(), /已保留收到的录像数据/);
  const body = requests.at(-1).body;
  assert.equal(body.id, 1);
  assert.equal(body.interrupted, true);
  assert.equal(body.expected_size_bytes, 6);
  assert.equal(camera.activeVideoId(), null);
});

test('an unconfirmed finish fails even after all chunks upload', async () => {
  const { camera, requests } = setup((url) => {
    if (url.pathname === '/api/video/finish') {
      return { ok: true, json: async () => ({ ok: false, msg: '录像保存失败' }) };
    }
  });
  await camera.startRecording(parcel('A'));
  await assert.rejects(camera.stopRecording(), /录像保存失败/);
  assert.equal(requests.filter(({ url }) => url.pathname === '/api/video/finish').length, 2);
});
