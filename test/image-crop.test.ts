import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const main = fs.readFileSync(path.join(root, 'web/js/main.js'), 'utf8');
const cropStart = main.indexOf('/** Canvas cropping keeps a still frame only; animated sources are uploaded without alteration. */');
const cropEnd = main.indexOf('async function uploadIdentityImage(file, kind)', cropStart);
assert.ok(cropStart >= 0 && cropEnd > cropStart, 'cropper implementation boundaries exist');
const cropCode = main.slice(cropStart, cropEnd);

function cropper() {
  const elements = new Map<string, any>();
  const revoked: string[] = [];
  const uploads: any[] = [];
  const draws: any[] = [];
  let urlNumber = 0;
  const makeElement = (id: string, extra: Record<string, any> = {}) => {
    const listeners = new Map<string, Function>();
    const element: any = {
      id,
      hidden: true,
      disabled: false,
      value: '',
      textContent: '',
      src: '',
      style: {} as Record<string, string>,
      classList: { toggle: (_name: string, _on: boolean) => {} },
      clientWidth: id === 'imageCropFrame' ? 400 : 0,
      clientHeight: id === 'imageCropFrame' ? 100 : 0,
      files: [],
      focus() {},
      click() {},
      setPointerCapture(_id: number) {},
      hasPointerCapture(_id: number) { return true; },
      addEventListener(name: string, callback: Function) { listeners.set(name, callback); },
      removeAttribute(name: string) { if (name === 'src') this.src = ''; },
      dispatch(name: string, event: any = {}) { listeners.get(name)?.(event); },
      ...extra,
    };
    elements.set(id, element);
    return element;
  };
  const frame = makeElement('imageCropFrame');
  const source = makeElement('imageCropSource', {
    naturalWidth: 800,
    naturalHeight: 600,
    async decode() {},
  });
  const zoom = makeElement('imageCropZoom');
  let inlineCrop = false;
  const modal = makeElement('imageCropModal', {
    classList: {
      toggle() {},
      add(name: string) { if (name === 'image-crop-backdrop--inline') inlineCrop = true; },
      remove(name: string) { if (name === 'image-crop-backdrop--inline') inlineCrop = false; },
      contains(name: string) { return name === 'image-crop-backdrop--inline' && inlineCrop; },
    },
  });
  const coverActions = makeElement('profileCoverActions');
  const coverEditor = {
    append() { inlineCrop = true; },
    querySelector(selector: string) { return selector === '.profile-cover-actions' ? coverActions : null; },
    insertBefore() { inlineCrop = false; },
  };
  makeElement('profileEditPopup', { hidden: false, querySelector: () => coverEditor });
  const apply = makeElement('imageCropApply');
  const cancel = makeElement('imageCropCancel');
  makeElement('imageCropTitle');
  const canvasContext = { drawImage: (...args: any[]) => draws.push(args) };
  const context: Record<string, any> = {
    $: (id: string) => elements.get(id),
    window: { addEventListener() {} },
    document: {
      body: { append() { inlineCrop = false; } },
      createElement: (tag: string) => tag === 'canvas' ? {
        width: 0,
        height: 0,
        getContext: () => canvasContext,
        toBlob: (callback: Function) => callback(new Blob(['cropped'], { type: 'image/webp' })),
      } : makeElement(tag),
    },
    URL: {
      createObjectURL: () => `blob:test-${++urlNumber}`,
      revokeObjectURL: (url: string) => revoked.push(url),
    },
    Image: class {
      naturalWidth = 800;
      naturalHeight = 600;
      src = '';
      async decode() {}
    },
    File,
    Blob,
    TextDecoder,
    t: (key: string) => key,
    closeOnBackdrop() {},
    identityHint() {},
    uploadIdentityImage: async (file: File, kind: string) => uploads.push({ file, kind }),
    uploadKind: 'cover',
    cropSourceFile: null,
    cropSourceUrl: null,
    cropImageSize: { width: 0, height: 0 },
    cropLeft: 0,
    cropTop: 0,
    cropScale: 0,
    cropPointer: null,
    profile: null,
    profileEditOpen: () => true,
    fetch: async () => { throw new Error('unexpected fetch'); },
  };
  vm.runInNewContext(cropCode, context, { filename: 'main.js cropper' });
  return { context, elements, frame, source, zoom, modal, apply, cancel, revoked, uploads, draws, get inlineCrop() { return inlineCrop; } };
}

test('opening a banner crop initializes the 4:1 frame, source and centered zoom', async () => {
  const c = cropper();
  const file = new File(['image'], 'banner.png', { type: 'image/png' });
  await vm.runInNewContext('openImageCrop(testFile, "cover")', { ...c.context, testFile: file });
  assert.equal(c.modal.hidden, false);
  assert.equal(c.inlineCrop, true);
  assert.equal(c.source.src, 'blob:test-1');
  assert.equal(c.source.style.width, '500px');
  assert.equal(c.source.style.height, '375px');
  assert.equal(c.source.style.left, '-50px');
  assert.equal(c.source.style.top, '-137.5px');
  assert.equal(c.zoom.value, '1.25');
  assert.equal(c.apply.disabled, false);
  assert.equal(c.cancel.id, 'imageCropCancel');
});

test('dragging repositions the banner and clamps it to cover the crop frame', async () => {
  const c = cropper();
  const file = new File(['image'], 'banner.png', { type: 'image/png' });
  c.context.testFile = file;
  await vm.runInNewContext('openImageCrop(testFile, "cover")', c.context);
  let prevented = false;
  c.frame.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 100, clientY: 100, preventDefault() { prevented = true; } });
  c.frame.dispatch('pointermove', { pointerId: 7, clientX: 145, clientY: 130 });
  assert.equal(prevented, true);
  assert.equal(c.source.style.left, '-5px');
  assert.equal(c.source.style.top, '-107.5px');
  c.frame.dispatch('pointermove', { pointerId: 7, clientX: 1000, clientY: 1000 });
  assert.equal(c.source.style.left, '0px');
  assert.equal(c.source.style.top, '0px');
  c.frame.dispatch('pointermove', { pointerId: 7, clientX: 0, clientY: 0 });
  assert.equal(c.source.style.left, '-100px');
  assert.equal(c.source.style.top, '-275px');
  c.frame.dispatch('pointerup');
  assert.equal(c.context.cropPointer, null);
});

test('zoom keeps the crop centered and cancel releases the source URL', async () => {
  const c = cropper();
  c.context.testFile = new File(['image'], 'banner.png', { type: 'image/png' });
  await vm.runInNewContext('openImageCrop(testFile, "cover")', c.context);
  c.zoom.value = '2';
  c.zoom.oninput();
  assert.equal(c.source.style.width, '800px');
  assert.equal(c.source.style.height, '600px');
  assert.equal(c.source.style.left, '-200px');
  assert.equal(c.source.style.top, '-250px');
  c.cancel.onclick();
  assert.equal(c.modal.hidden, true);
  assert.equal(c.inlineCrop, false);
  assert.equal(c.source.src, '');
  assert.deepEqual(c.revoked, ['blob:test-1']);
  assert.equal(c.context.cropSourceFile, null);
});

test('crop and upload produces a 1600 by 400 WebP banner and closes the cropper', async () => {
  const c = cropper();
  c.context.testFile = new File(['image'], 'banner.png', { type: 'image/png' });
  await vm.runInNewContext('openImageCrop(testFile, "cover")', c.context);
  await c.apply.onclick();
  assert.equal(c.draws.length, 1);
  assert.equal(c.draws[0][0], c.source);
  assert.deepEqual(c.draws[0].slice(5), [0, 0, 1600, 400]);
  assert.equal(c.uploads.length, 1);
  assert.equal(c.uploads[0].kind, 'cover');
  assert.equal(c.uploads[0].file.name, 'banner-cropped.webp');
  assert.equal(c.uploads[0].file.type, 'image/webp');
  assert.equal(c.modal.hidden, true);
  assert.equal(c.inlineCrop, false);
  assert.deepEqual(c.revoked, ['blob:test-1']);
});
