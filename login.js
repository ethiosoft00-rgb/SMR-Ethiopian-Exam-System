// ============================================================
// js/login.js  —  Login page logic for SMR
// Uses the global `supabase` client and helpers from index.html.
// Do NOT declare `const supabase` or `let supabase` here.
// ============================================================

function loginMsg(text, type) {
  var m = document.getElementById('msg');
  if (!m) return;
  if (!text) { m.className = 'msg'; m.textContent = ''; return; }
  m.className = 'msg ' + (type === 'ok' ? 'ok' : 'err');
  m.textContent = text;
}

function showForgot() {
  document.getElementById('loginView').style.display = 'none';
  document.getElementById('forgotView').style.display = 'block';
  loginMsg('');
}

function showLogin() {
  document.getElementById('forgotView').style.display = 'none';
  document.getElementById('loginView').style.display = 'block';
  loginMsg('');
}

async function doLogin() {
  var idEl = document.getElementById('loginId');
  var pwEl = document.getElementById('password');
  if (!idEl || !pwEl) return;

  var loginId = idEl.value.trim();
  var password = pwEl.value;
  if (!loginId || !password) { loginMsg('Enter your ID and password.'); return; }

  var btn = document.querySelector('#loginView button');
  if (btn) setButtonLoading(btn, 'Logging in...');
  loginMsg('');

  try {
    // 1) Find the email linked to this login ID
    var opt = await supabase.rpc('get_login_options', { p_login_id: loginId });
    if (opt.error) throw new Error('Lookup failed: ' + opt.error.message);

    var row = Array.isArray(opt.data) ? opt.data[0] : opt.data;
    if (!row) throw new Error('ID not found.');

    var email = row.email || row.login_email || row.user_email || null;
    if (!email) throw new Error('This ID has no password yet. Click "First time? Create your password".');

    // 2) Sign in
    var auth = await supabase.auth.signInWithPassword({ email: email, password: password });
    if (auth.error) throw new Error('Wrong ID or password.');

    // 3) Read the role and go to the right page
    var prof = await supabase.from('profiles').select('role, is_banned, status').eq('id', auth.data.user.id).single();
    if (prof.error || !prof.data) {
      await supabase.auth.signOut();
      throw new Error('Profile not found.');
    }
    if (prof.data.is_banned === true || prof.data.status === 'banned') {
      await supabase.auth.signOut();
      throw new Error('This account is banned. Contact the admin.');
    }

    var role = prof.data.role;
    if (role !== 'admin' && role !== 'teacher' && role !== 'student') {
      await supabase.auth.signOut();
      throw new Error('Unknown role: ' + role);
    }

    loginMsg('Login successful...', 'ok');
    window.location.hash = role;   // index.html reloads the page on hash change
  } catch (e) {
    loginMsg(e.message || 'Login failed.');
    console.error('Login error:', e);
    if (btn) clearButtonLoading(btn);
  }
}

async function doForgot() {
  var id = document.getElementById('forgotId').value.trim();
  var email = document.getElementById('forgotEmail').value.trim();
  if (!id || !email) { loginMsg('Enter your ID and email.'); return; }

  var r = await supabase.from('password_reset_requests').insert({ login_id: id, email: email });
  if (r.error) { loginMsg('Could not send: ' + r.error.message); return; }
  loginMsg('Request sent to admin.', 'ok');
}

// Pressing Enter submits the login form
document.addEventListener('keydown', function (e) {
  var loginView = document.getElementById('loginView');
  if (e.key === 'Enter' && loginView && loginView.style.display !== 'none' &&
      document.getElementById('loginId')) {
    doLogin();
  }
});