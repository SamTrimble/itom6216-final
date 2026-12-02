// Which portal is this tab showing?
//   ?portal=care → Caregiver portal (manage one or more loved ones)
//   ?portal=me   → My Health portal (a person managing their own medications)
// Each portal keeps its own data in the browser, so both can be open side by side.

let p = null;
try {
  const q = new URLSearchParams(location.search).get('portal');
  p = q || localStorage.getItem('carekeeper.portal');
  if (p !== 'me' && p !== 'care') p = null;
  if (p) {
    localStorage.setItem('carekeeper.portal', p);
    if (!q) history.replaceState(null, '', `${location.pathname}?portal=${p}${location.hash}`);
  }
} catch (e) { /* not in a browser */ }

export const PORTAL = p;
export const SELF = p === 'me';
export const MY_ROLE = SELF ? 'patient' : 'caregiver';

export function portalUrl(portal, hash = '') {
  return `${location.origin}${location.pathname}?portal=${portal}${hash}`;
}
export function goToPortal(portal, hash = '') {
  try { localStorage.setItem('carekeeper.portal', portal); } catch (e) { /* ignore */ }
  location.href = portalUrl(portal, hash);
}
