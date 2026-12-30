// Runs inside the page, in a separate JavaScript world the page's own scripts cannot reach.
// Finds the sign-in fields and keeps references to them; returns only counts and labels.
export const WORLD = 'dummypass';

export const LOOK = `(() => {
  const inputs = [], buttons = [];
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el instanceof HTMLInputElement) inputs.push(el);
      if (el instanceof HTMLButtonElement || el.getAttribute('role') === 'button') buttons.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(document);
  const usable = (el) => {
    if (el.disabled || el.readOnly || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const hint = (el) => (el.getAttribute('autocomplete') || '').toLowerCase();
  const names = (el) => [el.name, el.id, el.getAttribute('aria-label'), el.placeholder, el.getAttribute('data-testid'),
    ...[...(el.labels || [])].map((l) => l.textContent)].join(' ').toLowerCase();
  const seen = inputs.filter(usable);
  const code = (el) => hint(el).includes('one-time-code')
    || /\\botp|one.?time|2fa|two.?factor|totp|verification|security.?code|auth\\w*.?code|passcode|\\bcode\\b|\\bpin\\b/.test(names(el));
  const passwords = seen.filter((el) => (el.type === 'password' || hint(el).includes('current-password')) && !hint(el).includes('one-time-code'));
  const current = passwords.filter((el) => !hint(el).includes('new-password'));
  const typed = seen.filter((el) => ['text', 'email', 'tel', 'number', ''].includes(el.type) && !passwords.includes(el));
  const users = typed.filter((el) => !/search|captcha/.test(names(el)) && !code(el)
    && (/username|email/.test(hint(el)) || el.type === 'email' || /user|e-?mail|login|identifier|account|phone|handle/.test(names(el))));
  const password = current[0] || null;
  const before = password && users.filter((u) => u.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING);
  const user = password ? before.at(-1) || users.find((u) => u.form && u.form === password.form) || null : users[0] || null;
  const boxes = typed.filter((el) => el.maxLength === 1);
  const codes = boxes.length >= 4 && boxes.length <= 8 ? boxes : typed.filter(code).slice(0, 1);
  const main = password || codes[0] || user;
  const near = main && (main.form ? buttons.filter((b) => b.form === main.form || main.form.contains(b)) : buttons);
  const submit = main && [...near, ...inputs.filter((i) => i.type === 'submit' && i.form === main.form)].filter(usable)
    .find((b) => !/show|hide|forgot|reset|passkey|google|apple|microsoft|github|sso|cancel|back/i.test(b.textContent + ' ' + (b.getAttribute('aria-label') || ''))
      && (b.type === 'submit' || /sign.?in|log.?in|continue|next|submit|verify/i.test(b.textContent))) || null;
  globalThis.found = { password, user, codes, submit };
  return {
    password: !!password, user: !!user, codes: codes.length, signUp: !current.length && passwords.length > 0,
    fieldName: password && (password.name || password.id || ''), room: password ? password.maxLength : -1,
    visible: document.visibilityState === 'visible', ready: document.readyState !== 'loading',
  };
})()`;

/** Focus and select one found field; true when typing will land in it. */
export const FOCUS = `(which, i) => {
  const el = which === 'codes' ? found.codes[i] : found[which];
  if (!el || !el.isConnected) return false;
  el.scrollIntoView({ block: 'center' });
  el.focus();
  try { el.select(); } catch {}
  return el.getRootNode().activeElement === el;
}`;

export const LENGTH = `(which, i) => (which === 'codes' ? found.codes[i] : found[which]).value.length`;

/** For the few forms that ignore typed text: set the value the way the browser itself would. */
export const SET = `(which, i, value) => {
  const el = which === 'codes' ? found.codes[i] : found[which];
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return el.value.length;
}`;

export const CLICK = `() => { if (!found.submit || !found.submit.isConnected) return false; found.submit.click(); return true; }`;
