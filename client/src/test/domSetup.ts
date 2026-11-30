import { JSDOM } from 'jsdom';
import * as nodeModule from 'node:module';

if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) {
        return { format: 'module', shortCircuit: true, source: 'export default {};' };
      }
      if (url.includes('?worker')) {
        return {
          format: 'module',
          shortCircuit: true,
          source: 'export default class FakeWorker { postMessage() {} terminate() {} }',
        };
      }
      if (url.includes('/@xterm/xterm/')) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export class Terminal {
              cols = 80;
              rows = 24;
              _listeners = [];
              loadAddon() {}
              open() {}
              write() {}
              writeln() {}
              clear() {}
              focus() {}
              dispose() {}
              onData(fn) {
                this._listeners.push(fn);
                return { dispose: () => {} };
              }
            }
          `,
        };
      }
      if (url.includes('/@xterm/addon-fit/')) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export class FitAddon {
              fit() {}
              dispose() {}
            }
          `,
        };
      }
      if (url.includes('/y-monaco/')) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export class MonacoBinding {
              constructor(ytext, monacoModel, editors = new Set(), awareness = null) {
                this.ytext = ytext;
                this.monacoModel = monacoModel;
                this.editors = editors;
                this.awareness = awareness;
                this._decorations = new Map();
                if (monacoModel && ytext && monacoModel.getValue() !== ytext.toString()) {
                  monacoModel.setValue(ytext.toString());
                }
              }
              _rerenderDecorations() {}
              destroy() {}
            }
          `,
        };
      }
      if (url.includes('/monaco-editor/')) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            class Disposable { dispose() {} }
            export class Range {
              constructor(sl, sc, el, ec) {
                this.startLineNumber = sl;
                this.startColumn = sc;
                this.endLineNumber = el;
                this.endColumn = ec;
              }
              isEmpty() { return false; }
            }
            export const editor = {
              defineTheme() {},
              setTheme() {},
              getModel() { return null; },
              createModel(val = '', lang = 'plaintext') {
                return {
                  _val: String(val),
                  _lang: lang,
                  _ver: 1,
                  _disposed: false,
                  getValue() { return this._val; },
                  setValue(v) { this._val = String(v); this._ver++; },
                  getLanguageId() { return this._lang; },
                  getValueInRange() { return this._val; },
                  getVersionId() { return this._ver; },
                  getOffsetAt() { return this._val.length; },
                  getPositionAt() { return { lineNumber: 1, column: 1 }; },
                  getFullModelRange() { return new Range(1, 1, 1, 1); },
                  applyEdits() { return []; },
                  onDidChangeContent() { return new Disposable(); },
                  onWillDispose() { return new Disposable(); },
                  isDisposed() { return this._disposed; },
                  dispose() { this._disposed = true; },
                };
              },
              setModelLanguage(model, lang) { if (model) model._lang = lang; },
              create(el) {
                let model = null;
                if (el) el.dataset.monacoMounted = 'true';
                return {
                  getValue: () => model?.getValue() ?? '',
                  setValue(v) { model?.setValue(v); },
                  getModel: () => model,
                  setModel(m) { model = m; },
                  updateOptions() {},
                  focus() {},
                  layout() {},
                  dispose() {},
                  pushUndoStop() {},
                  executeEdits(_src, edits) {
                    if (model && edits?.[0]) model.setValue(edits[0].text ?? '');
                    return true;
                  },
                  trigger() {},
                  getSelection: () => new Range(1, 1, 1, 1),
                  getPosition: () => ({ lineNumber: 1, column: 1 }),
                  deltaDecorations: () => [],
                  createDecorationsCollection: () => ({ set() {}, clear() {} }),
                  onDidChangeModelContent: () => new Disposable(),
                  onDidChangeCursorPosition: () => new Disposable(),
                  onDidChangeCursorSelection: () => new Disposable(),
                  onMouseDown: () => new Disposable(),
                  onDidFocusEditorText: () => new Disposable(),
                  addCommand() {},
                };
              },
              createDiffEditor(el) {
                let model = null;
                if (el) el.dataset.monacoDiffMounted = 'true';
                return {
                  setModel(m) { model = m; },
                  getModel: () => model,
                  updateOptions() {},
                  layout() {},
                  dispose() {},
                };
              },
              setModelMarkers() {},
              MouseTargetType: { GUTTER_GLYPH_MARGIN: 2, GUTTER_LINE_NUMBERS: 3 },
            };
            export const languages = {
              registerInlineCompletionsProvider: () => new Disposable(),
              setMonarchTokensProvider: () => {},
            };
            export const Uri = {
              parse: (s) => ({ toString: () => String(s), path: String(s) }),
            };
            export const KeyMod = { CtrlCmd: 2048, Shift: 1024 };
            export const KeyCode = { KeyS: 49, Enter: 3 };
            export default { editor, languages, Range, Uri, KeyMod, KeyCode };
          `,
        };
      }
      return nextLoad(url, context);
    },
  });
}

let initialized = false;

export function setupDomEnvironment(): void {
  if (initialized) return;
  initialized = true;

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:3000/',
  });

  const win = dom.window as unknown as Window & typeof globalThis;

  Object.assign(globalThis, {
    window: win,
    self: win,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLDialogElement: dom.window.HTMLDialogElement,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    CustomEvent: dom.window.CustomEvent,
    DOMException: dom.window.DOMException,
    Node: dom.window.Node,
  });

  if (typeof navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', {
      value: dom.window.navigator,
      configurable: true,
    });
  }

  // JSDOM does not implement HTMLDialogElement.showModal / close natively
  if (dom.window.HTMLDialogElement) {
    const proto = dom.window.HTMLDialogElement.prototype as unknown as {
      open: boolean;
      returnValue: string;
      showModal?: () => void;
      close?: () => void;
    };
    if (!proto.showModal) {
      proto.showModal = function showModal(this: HTMLDialogElement) {
        this.setAttribute('open', '');
      };
    }
    if (!proto.close) {
      proto.close = function close(this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new dom.window.Event('close'));
      };
    }
  }

  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
}

setupDomEnvironment();
