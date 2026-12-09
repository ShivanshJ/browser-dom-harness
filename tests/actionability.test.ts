import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkActionability,
  describeElement,
  isElementDisabled,
  isElementOccluded,
  isElementReadOnly,
} from '../src/browser/actionability.js';

describe('actionability guards', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('detects native disabled attribute on button', () => {
    document.body.innerHTML = '<button id="save-btn" disabled>Save</button>';
    const btn = document.getElementById('save-btn') as HTMLButtonElement;

    const disabledCheck = isElementDisabled(btn);
    expect(disabledCheck.disabled).toBe(true);
    expect(disabledCheck.reason?.toLowerCase()).toContain('disabled');

    const result = checkActionability(btn, 'click', 3);
    expect(result.actionable).toBe(false);
    if (!result.actionable) {
      expect(result.errorCode).toBe('ELEMENT_DISABLED');
      expect(result.error).toContain('[3]');
    }
  });

  it('detects aria-disabled="true" on custom interactive elements', () => {
    document.body.innerHTML = '<div id="submit" role="button" aria-disabled="true">Submit</div>';
    const div = document.getElementById('submit') as HTMLElement;

    const disabledCheck = isElementDisabled(div);
    expect(disabledCheck.disabled).toBe(true);
    expect(disabledCheck.reason).toContain('aria-disabled');

    const result = checkActionability(div, 'click', 1);
    expect(result.actionable).toBe(false);
    if (!result.actionable) {
      expect(result.errorCode).toBe('ELEMENT_DISABLED');
    }
  });

  it('detects ancestor disabled fieldset and honors first legend exemption', () => {
    document.body.innerHTML = `
      <fieldset disabled>
        <legend><button id="legend-btn">Edit</button></legend>
        <legend><button id="second-legend-btn">Other</button></legend>
        <button id="save-btn">Save</button>
      </fieldset>
    `;
    const legendBtn = document.getElementById('legend-btn') as HTMLButtonElement;
    const secondLegendBtn = document.getElementById('second-legend-btn') as HTMLButtonElement;
    const saveBtn = document.getElementById('save-btn') as HTMLButtonElement;

    expect(isElementDisabled(saveBtn).disabled).toBe(true);
    expect(checkActionability(saveBtn, 'click', 2)).toMatchObject({
      actionable: false,
      errorCode: 'ELEMENT_DISABLED',
    });

    expect(isElementDisabled(secondLegendBtn).disabled).toBe(true);
    expect(checkActionability(legendBtn, 'click', 0)).toEqual({ actionable: true });
  });

  it('detects ancestor [inert] subtree', () => {
    document.body.innerHTML = '<div inert><button id="inert-btn">Save</button></div>';
    const btn = document.getElementById('inert-btn') as HTMLButtonElement;

    const disabledCheck = isElementDisabled(btn);
    expect(disabledCheck.disabled).toBe(true);
    expect(disabledCheck.reason).toContain('inert');

    const result = checkActionability(btn, 'click', 0);
    expect(result).toMatchObject({
      actionable: false,
      errorCode: 'ELEMENT_DISABLED',
    });
  });

  it('detects computed pointer-events: none on element or ancestor', () => {
    document.body.innerHTML = `
      <button id="self-pe" style="pointer-events: none">Save</button>
      <div style="pointer-events: none">
        <button id="child-pe">Save Child</button>
      </div>
    `;
    const selfBtn = document.getElementById('self-pe') as HTMLButtonElement;
    const childBtn = document.getElementById('child-pe') as HTMLButtonElement;

    const selfCheck = isElementDisabled(selfBtn);
    expect(selfCheck.disabled).toBe(true);
    expect(selfCheck.reason).toContain('pointer-events');

    expect(checkActionability(selfBtn, 'click', 0)).toMatchObject({
      actionable: false,
      errorCode: 'ELEMENT_DISABLED',
    });
    expect(checkActionability(childBtn, 'click', 1)).toMatchObject({
      actionable: false,
      errorCode: 'ELEMENT_DISABLED',
    });
  });

  it('detects readonly and aria-readonly="true" for input/select while allowing click', () => {
    document.body.innerHTML = `
      <input id="ro-attr" readonly value="fixed" />
      <input id="ro-aria" aria-readonly="true" value="locked" />
    `;
    const roAttr = document.getElementById('ro-attr') as HTMLInputElement;
    const roAria = document.getElementById('ro-aria') as HTMLInputElement;

    expect(isElementReadOnly(roAttr).readOnly).toBe(true);
    expect(isElementReadOnly(roAria).readOnly).toBe(true);

    expect(checkActionability(roAttr, 'input', 2)).toMatchObject({
      actionable: false,
      errorCode: 'ELEMENT_READONLY',
    });
    expect(checkActionability(roAria, 'input', 3)).toMatchObject({
      actionable: false,
      errorCode: 'ELEMENT_READONLY',
    });
    expect(checkActionability(roAttr, 'click', 2)).toEqual({ actionable: true });
  });

  it('detects detached elements as ELEMENT_DETACHED', () => {
    const detached = document.createElement('button');
    detached.textContent = 'Ghost';

    const result = checkActionability(detached, 'click', 4);
    expect(result.actionable).toBe(false);
    if (!result.actionable) {
      expect(result.errorCode).toBe('ELEMENT_DETACHED');
      expect(result.error).toContain('detached');
    }
  });

  it('returns ELEMENT_NOT_FOUND for null or undefined element', () => {
    expect(checkActionability(null, 'click', 7)).toMatchObject({
      actionable: false,
      errorCode: 'ELEMENT_NOT_FOUND',
    });
    expect(checkActionability(undefined, 'input')).toMatchObject({
      actionable: false,
      errorCode: 'ELEMENT_NOT_FOUND',
    });
  });

  it('detects occluded elements via elementFromPoint and allows child hit targets', () => {
    document.body.innerHTML = `
      <button id="target"><span id="inner">Save</span></button>
      <div class="modal-backdrop"></div>
    `;
    const btn = document.getElementById('target') as HTMLButtonElement;
    const inner = document.getElementById('inner') as HTMLSpanElement;
    const backdrop = document.querySelector('.modal-backdrop') as HTMLDivElement;

    vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue({
      x: 10,
      y: 20,
      left: 10,
      top: 20,
      width: 120,
      height: 40,
      right: 130,
      bottom: 60,
      toJSON: () => ({}),
    });

    const hitSpy = vi.spyOn(document, 'elementFromPoint').mockReturnValue(backdrop);
    const occluded = isElementOccluded(btn);
    expect(occluded.occluded).toBe(true);
    expect(occluded.blockerDescription).toContain('modal-backdrop');

    const checkBlocked = checkActionability(btn, 'click', 5);
    expect(checkBlocked.actionable).toBe(false);
    if (!checkBlocked.actionable) {
      expect(checkBlocked.errorCode).toBe('ELEMENT_OCCLUDED');
      expect(checkBlocked.error).toContain('modal-backdrop');
    }

    hitSpy.mockReturnValue(inner);
    expect(isElementOccluded(btn)).toEqual({ occluded: false });
    expect(checkActionability(btn, 'click', 5)).toEqual({ actionable: true });
  });

  it('allows enabled, connected elements and formats element descriptions cleanly', () => {
    document.body.innerHTML = '<button id="save" class="primary">Save Changes</button>';
    const btn = document.getElementById('save') as HTMLButtonElement;

    expect(describeElement(btn)).toContain('button#save');
    expect(describeElement(btn)).toContain('Save Changes');
    expect(checkActionability(btn, 'click', 0)).toEqual({ actionable: true });
  });
});
