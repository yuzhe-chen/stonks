/* The relay ladder: other roads to this site's backend for networks that block it (FCPS blocks script.google.com, workers.dev,
 * vercel.app and netlify.app). The page calls its backend directly first. When that fails (a network error, or a filter's block
 * page instead of JSON), the same request goes through these rungs in order, starting with the last one that worked; after one
 * such failure the page uses the ladder first for 12 hours (falling back to the direct call if every rung fails).
 * The relays (saxon-planner/planner/relay and formrelay) forward only to their own list of web apps; `kind` names this site's.
 *
 *   1. Google Translate's proxy (translate.goog) in front of the Vercel and Netlify relays: GET only, so the request rides in
 *      the address (base64url, up to about 12 KB) and the answer comes back on a Firebase RTDB channel.
 *   2. The Forms relay: the request goes in as a Google Form answer (docs.google.com), the answer comes back on the channel.
 *   3. The relays' own addresses, as plain POSTs.
 *
 * A channel is /r/<32 random hex>, made by this page for one call; replies come in chunks (p0, p1, ...).
 */
const S = 'https:' + '/' + '/';
const FDB = S + 'saxonplanner-default-rtdb.firebaseio.com';
const TG = ['reedbank--eta-vercel-app', 'kelpbed-netlify-app'];
const FORM = { u: S + 'docs.google.com/forms/d/e/1FAIpQLScnxyKZFnSGrgAjRUihgrTkSAfCHVEMdd5PoK6Wz_CFeSPm_g/formResponse', e: '1951068254' };
const HTTP = [S + 'reedbank-eta.vercel.app', S + 'kelpbed.netlify.app', S + 'tidepool.ambicant.workers.dev'];
const RUNGS = TG.map((h) => '@tg:' + h).concat(['@form']).concat(HTTP);
const KEY = 'relay-ladder';
const F = (...a) => globalThis.fetch(...a);
let sticky = false, pref = 0;
try {
  const saved = (localStorage.getItem(KEY) || '').split('|');
  sticky = Date.now() - (+saved[0] || 0) < 432e5;
  pref = Math.max(0, Math.min(+saved[1] || 0, RUNGS.length - 1));
} catch (e) { /* storage blocked: no memory between pages */ }

/* a relay's own failure is {"ok":false,"error":"relay"} (or "bad"); anything else that is a JSON object is the backend's answer */
function reply(o) {
  if (!o || typeof o !== 'object' || (o.ok === false && (o.error === 'relay' || o.error === 'bad'))) throw new Error('no reply');
  return o;
}

function channel(submit, ms) {
  return new Promise((resolve, reject) => {
    const b = new Uint8Array(16); crypto.getRandomValues(b);
    const c = Array.prototype.map.call(b, (x) => ('0' + x.toString(16)).slice(-2)).join('');
    const parts = {}; let done = false, es = null;
    const timer = setTimeout(() => end(reject, new Error('channel timeout')), ms);
    function end(f, v) { if (done) return; done = true; clearTimeout(timer); try { es.close(); } catch (e) { /* closed */ } f(v); }
    function take(path, d) {
      if (!d) return;
      if (path === '/') { for (const q in d) parts[q] = d[q]; } else parts[path.slice(1)] = d;
      let n = 0, have = 0;
      for (const k in parts) if (parts[k] && typeof parts[k].d === 'string') { have += 1; n = parts[k].n; }
      if (!n || have < n) return;
      let text = '';
      for (let i = 0; i < n; i += 1) { if (!parts['p' + i]) return; text += parts['p' + i].d; }
      try { end(resolve, reply(JSON.parse(text))); } catch (e) { end(reject, e); }
    }
    function on(event) { try { const m = JSON.parse(event.data); if (m) take(m.path, m.data); } catch (e) { /* keep-alive */ } }
    try { es = new EventSource(FDB + '/r/' + c + '.json'); } catch (e) { end(reject, e); return; }
    es.addEventListener('put', on);
    es.addEventListener('patch', on);
    Promise.resolve().then(() => submit(c)).catch((e) => end(reject, e));
  });
}

function viaTranslate(kind, body, host) {
  let b64 = '';
  try { b64 = btoa(unescape(encodeURIComponent(body))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); } catch (e) { return Promise.reject(e); }
  if (b64.length > 12000) return Promise.reject(new Error('too big for translate'));
  return channel((c) => F(S + host + '.translate.goog/q?c=' + c + '&t=' + kind + '&b=' + b64 + '&_x_tr_sl=auto&_x_tr_tl=en', { mode: 'no-cors', credentials: 'omit' }), 20000);
}

function viaForm(kind, body) {
  return channel((c) => F(FORM.u, { method: 'POST', mode: 'no-cors', body: new URLSearchParams([['entry.' + FORM.e, JSON.stringify({ c, k: kind, b: body })]]) }), 60000);
}

function viaRelay(kind, body, base) {
  return F(base + '/' + kind, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body })
    .then((r) => r.json()).then(reply);
}

const rungType = (r) => (r === '@form' ? 'form' : r.slice(0, 4) === '@tg:' ? 'tg' : 'http');
function ladder(kind, body, only) {
  const order = RUNGS.slice(pref).concat(RUNGS.slice(0, pref)).filter((r) => !only || only.includes(rungType(r))); let i = 0;
  function next(err) {
    if (i >= order.length) return Promise.reject(err || new Error('The server could not be reached.'));
    const rung = order[i++];
    const attempt = rung === '@form' ? viaForm(kind, body)
      : rung.slice(0, 4) === '@tg:' ? viaTranslate(kind, body, rung.slice(4))
        : viaRelay(kind, body, rung);
    return attempt.then((o) => {
      pref = RUNGS.indexOf(rung); sticky = true;
      try { localStorage.setItem(KEY, Date.now() + '|' + pref); } catch (e) { /* storage blocked */ }
      return o;
    }, next);
  }
  return next();
}

/* kind: this site's letter on the relays; body: the exact text the page would POST to its backend; direct(): the page's own
   call, resolving to the parsed JSON answer (rejecting on a network error or a non-JSON answer). Resolves to the answer. */
export function relaySend(kind, body, direct) {
  if (sticky) return ladder(kind, body).catch(() => direct());
  return Promise.resolve().then(direct).catch(() => ladder(kind, body));
}

/* only the ladder (no direct call), limited to some kinds of rung: 'tg' (translate.goog), 'form', 'http' (the relays' own addresses) */
export const viaLadder = (kind, body, only) => ladder(kind, body, only);
