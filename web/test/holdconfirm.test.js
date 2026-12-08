import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { holdToConfirm } from '../src/ui/dom.js';
import { T } from '../src/ui/strings.js';

// A button stand-in with just what holdToConfirm touches (tests run in Node, no DOM).
function fakeButton() {
  const listeners = {};
  return {
    ownerDocument: Object.assign(new EventTarget(), { hidden: false, defaultView: new EventTarget() }),
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: { setProperty() {} },
    setAttribute() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 40, bottom: 40 }),
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    fire(type, ev = {}) { for (const fn of listeners[type] || []) fn({ type, preventDefault() {}, pointerId: 1, ...ev }); },
  };
}

describe('holdToConfirm (ui/dom.js)', () => {
  let btn, onConfirm, toast;
  beforeEach(() => {
    vi.useFakeTimers();
    btn = fakeButton();
    onConfirm = vi.fn();
    toast = vi.fn();
    holdToConfirm(btn, onConfirm, { ms: 600, toast });
  });
  afterEach(() => vi.useRealTimers());

  it('a tap runs nothing and only shows the toast', () => {
    btn.fire('pointerdown');
    vi.advanceTimersByTime(200);
    btn.fire('pointerup');
    btn.fire('click'); // the click a tap also produces adds nothing
    vi.advanceTimersByTime(2000);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(T.holdToOff);
  });

  it('a hold of ms runs the action exactly once, with no toast', () => {
    btn.fire('pointerdown');
    vi.advanceTimersByTime(600);
    vi.advanceTimersByTime(500); // kept holding past the threshold
    btn.fire('pointerup');
    btn.fire('click');
    vi.advanceTimersByTime(2000);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
  });

  it('sliding off the button cancels silently', () => {
    btn.fire('pointerdown');
    vi.advanceTimersByTime(300);
    btn.fire('pointermove', { clientX: 500, clientY: 20 });
    vi.advanceTimersByTime(2000);
    btn.fire('pointerup');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it('a pointer cancel (the system took the touch) cancels silently', () => {
    btn.fire('pointerdown');
    vi.advanceTimersByTime(300);
    btn.fire('pointercancel');
    vi.advanceTimersByTime(2000);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it('Enter held down confirms; released early it only toasts', () => {
    btn.fire('keydown', { key: 'Enter' });
    vi.advanceTimersByTime(600);
    btn.fire('keyup', { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();

    btn.fire('keydown', { key: ' ' });
    vi.advanceTimersByTime(200);
    btn.fire('keyup', { key: ' ' });
    vi.advanceTimersByTime(2000);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it.each(['visibilitychange', 'blur'])('cancels a pending hold on %s', (event) => {
    btn.fire('pointerdown');
    vi.advanceTimersByTime(550);
    const doc = btn.ownerDocument;
    doc.hidden = event === 'visibilitychange';
    (doc.hidden ? doc : doc.defaultView).dispatchEvent(new Event(event));
    vi.advanceTimersByTime(600);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    // The OS need not deliver pointerup after switching away. A new touch must still work.
    doc.hidden = false;
    btn.fire('pointerdown', { pointerId: 2 });
    vi.advanceTimersByTime(600);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('ignores a pointer compatibility click but hints on a later assistive click', () => {
    btn.fire('pointerdown');
    btn.fire('pointerup');
    vi.advanceTimersByTime(100);
    btn.fire('click');
    expect(toast).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    btn.fire('click');
    expect(toast).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('a bare click (VoiceOver double-tap) only shows the toast', () => {
    btn.fire('click');
    vi.advanceTimersByTime(2000);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(1);
  });
});
