// Minimal server-rendered HTML. Every interpolated value goes through esc().

export function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function layout(title: string, body: string, extraStyle = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; --bg:#f7f7f8; --card:#fff; --fg:#1f2328; --muted:#59636e; --accent:#1f6feb; --border:#d1d9e0; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0d1117; --card:#161b22; --fg:#e6edf3; --muted:#9198a1; --accent:#4493f8; --border:#30363d; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:16px;
         background:var(--bg); color:var(--fg); font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { width:100%; max-width:380px; background:var(--card); border:1px solid var(--border); border-radius:12px; padding:32px 28px; text-align:center; }
  h1 { font-size:1.25rem; margin:0 0 8px; }
  p { color:var(--muted); margin:0 0 24px; }
  a.button { display:block; padding:10px 16px; border-radius:8px; background:var(--accent); color:#fff; text-decoration:none; font-weight:600; }
  a.button:focus-visible { outline:3px solid var(--fg); outline-offset:2px; }
  a.secondary { display:inline-block; margin-top:16px; color:var(--accent); }
${extraStyle}</style>
</head>
<body>${body}</body>
</html>`;
}

export interface LoginPageOptions {
  startHref: string;
  providerName: string;
  notice?: string;
  /**
   * When set, Docmost's own sign-in page is embedded. Selecting the password
   * method shows it full-bleed and hides the provider bar entirely.
   */
  passwordEmbedSrc?: string | null;
  /** Fallback link, used when the embed is not offered. */
  passwordHref?: string | null;
}

const EMBED_STYLE = `
  /* The frame shows Docmost's sign-in form and nothing else. As soon as the
     sign-in succeeds the whole page leaves the frame (top-level navigation), so
     the wiki is never rendered inside a box. */
  html, body { height:100%; }
  body { display:flex; flex-direction:column; padding:0; min-height:100%;
         /* The base layout centres with align-items:center; in a column that
            means horizontal centring and would shrink the bar to its content. */
         align-items:stretch; justify-content:flex-start; }
  .topbar { flex:0 0 auto; display:flex; flex-direction:column; align-items:center; gap:8px;
            padding:16px 12px 14px; background:var(--card); border-bottom:1px solid var(--border); }
  .topbar .notice { color:var(--muted); font-size:.85rem; margin:0; }
  /* Prominent segmented control: the two methods are the first thing seen. */
  .seg { display:inline-flex; padding:4px; gap:4px; background:var(--bg);
         border:1px solid var(--border); border-radius:10px; }
  .seg button { font:inherit; font-size:.95rem; font-weight:600; cursor:pointer;
                min-width:148px; padding:10px 18px; border:0; border-radius:7px;
                background:transparent; color:var(--muted); }
  .seg button[aria-selected="true"] { background:var(--card); color:var(--fg);
                box-shadow:0 1px 3px rgba(0,0,0,.14); }
  .seg button:focus-visible { outline:2px solid var(--accent); outline-offset:1px; }
  .panel { flex:1 1 0; min-height:0; display:flex; }
  .panel[hidden] { display:none; }
  .panel-sso { align-items:center; justify-content:center; padding:24px; }
  /* The sign-in form gets the whole panel: no height cap, no shrink-wrapping. */
  .panel-pw { align-items:stretch; justify-content:stretch; padding:0; }
  .panel-pw iframe { flex:1 1 auto; width:100%; height:100%; border:0; display:block; background:var(--card); }
  .trouble { align-self:center; padding:6px 12px 10px; font-size:.75rem; color:var(--muted); }
  .trouble a { color:var(--accent); }
`;

const CARD_STYLE = `
  main { width:100%; max-width:380px; background:var(--card); border:1px solid var(--border); border-radius:12px; padding:32px 28px; text-align:center; }
  p.alt { margin:20px 0 0; font-size:.9rem; }
  p.alt a { color:var(--accent); }
`;

/** Switches between the provider panel and Docmost's embedded form. */
const SWITCH_SCRIPT = `
<script>
(function () {
  var tabs = [document.getElementById('m-sso'), document.getElementById('m-password')];
  var panels = { 'm-sso': 'p-sso', 'm-password': 'p-password' };
  var trouble = document.querySelector('.trouble');
  function select(id) {
    tabs.forEach(function (t) {
      var on = t.id === id;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      document.getElementById(panels[t.id]).hidden = !on;
      // The embed hint is only meaningful while the password form is on screen.
      if (trouble) trouble.style.display = (id === 'm-password') ? '' : 'none';
    });
  }
  tabs.forEach(function (t) {
    t.addEventListener('click', function () { select(t.id); });
  });

  // Once the embedded sign-in succeeds, Docmost navigates the frame off its login
  // route. That means the user is signed in — so this whole page navigates to the
  // app at top level. The wiki must never be rendered inside the frame: at that
  // point the frame is showing real workspace content at a cramped size.
  //
  // Docmost is a SPA: its post-login navigation is a History API pushState, which
  // fires neither "load" nor "hashchange". An earlier version listened only for
  // "load" and therefore never fired. Polling the frame's path is the reliable
  // way; it is cheap (same-origin, 250 ms) and stops as soon as it succeeds.
  //
  // Detection is intentionally coarse: only "left the login route" is observed,
  // never the app's internal routing, so MFA and password-reset detours cannot
  // trip it.
  var frame = document.getElementById('pw-frame');
  var leaving = false;
  function currentPath() {
    try { return frame.contentWindow.location.pathname; } catch (e) { return null; }
  }
  function check() {
    if (leaving) return;
    var path = currentPath();
    if (path && path !== '/login' && path.indexOf('/login/') !== 0) {
      leaving = true;
      var search = '';
      try { search = frame.contentWindow.location.search; } catch (e) {}
      window.location.replace(path + search);   // break out of the frame entirely
    }
  }
  frame.addEventListener('load', check);
  setInterval(check, 250);
})();
</script>`;

/**
 * Sign-in page.
 *
 * With `passwordEmbedSrc` the page offers two methods: the identity provider and
 * Docmost's own password form. The password method shows Docmost's page filling
 * the window, and once sign-in succeeds the whole page leaves the frame for the
 * app: workspace content is never rendered inside it.
 *
 * The frame's path is polled (same-origin) to notice that sign-in finished,
 * because Docmost navigates with the History API and fires no event we can hook.
 */
export function loginPage(opts: LoginPageOptions): string {
  const { startHref, providerName, notice, passwordEmbedSrc, passwordHref } = opts;

  if (passwordEmbedSrc) {
    return layout(
      'Sign in',
      `<div class="topbar">
  ${notice ? `<p class="notice">${esc(notice)}</p>` : ''}
  <div class="seg" role="tablist">
    <button id="m-password" role="tab" aria-selected="true" aria-controls="p-password">Password</button>
    <button id="m-sso" role="tab" aria-selected="false" aria-controls="p-sso">${esc(providerName)}</button>
  </div>
</div>
<div class="panel panel-pw" id="p-password" role="tabpanel" aria-labelledby="m-password">
  <iframe id="pw-frame" src="${esc(passwordEmbedSrc)}" title="Sign in with a password"></iframe>
</div>
<div class="panel panel-sso" id="p-sso" role="tabpanel" aria-labelledby="m-sso" hidden>
  <main>
    <h1>Sign in</h1>
    <p>Use your work account to continue.</p>
    <a class="button" href="${esc(startHref)}">Sign in with ${esc(providerName)}</a>
  </main>
</div>
<p class="trouble">Can't see the form? <a href="${esc(passwordEmbedSrc)}">Open it directly</a></p>
${SWITCH_SCRIPT}`,
      EMBED_STYLE,
    );
  }

  const passwordLink = passwordHref
    ? `
<p class="alt">Or <a href="${esc(passwordHref)}">sign in with a password</a></p>`
    : '';

  return layout(
    'Sign in',
    `<main>
  <h1>Sign in</h1>
  <p>${notice ? esc(notice) : 'Use your work account to continue.'}</p>
  <a class="button" href="${esc(startHref)}">Sign in with ${esc(providerName)}</a>${passwordLink}
</main>`,
    CARD_STYLE,
  );
}

export function errorPage(heading: string, message: string, retryHref = '/sso/login'): string {
  return layout(
    heading,
    `<main>
  <h1>${esc(heading)}</h1>
  <p>${esc(message)}</p>
  <a class="secondary" href="${esc(retryHref)}">Back to sign in</a>
</main>`,
    CARD_STYLE,
  );
}
